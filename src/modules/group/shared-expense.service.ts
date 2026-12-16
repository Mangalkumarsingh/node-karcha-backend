import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../prisma";
import { AppError } from "../../errors/AppError";

interface CreateExpenseInput {
  title: string;
  description?: string;
  amount: number;
  paidByUserId: string;
  splitType?: string;
  participantIds: string[];
}

const USER_SELECT = {
  id: true,
  name: true,
  email: true,
  phoneNumber: true,
  profileImageUrl: true,
} as const;

export class SharedExpenseService {
  public static async createExpense(
    groupId: string,
    data: CreateExpenseInput,
    callerUserId: string
  ) {
    if (data.amount <= 0) {
      throw new AppError(400, "Expense amount must be greater than zero");
    }

    const participantIds = data.participantIds;
    const uniqueIds = Array.from(new Set(participantIds));
    if (uniqueIds.length !== participantIds.length) {
      throw new AppError(400, "Duplicate participants are not allowed");
    }
    if (uniqueIds.length === 0) {
      throw new AppError(400, "Participants list cannot be empty");
    }

    const allRequiredMemberIds = Array.from(new Set([callerUserId, data.paidByUserId, ...uniqueIds]));

    const [group, activeMembers] = await Promise.all([
      prisma.expenseGroup.findFirst({
        where: { id: groupId, archivedAt: null },
        select: { id: true, currency: true },
      }),
      prisma.groupMember.findMany({
        where: {
          groupId,
          userId: { in: allRequiredMemberIds },
          status: "ACTIVE",
        },
        select: { userId: true },
      }),
    ]);

    if (!group) {
      throw new AppError(404, "Group not found");
    }

    const activeMemberSet = new Set(activeMembers.map((m) => m.userId));
    if (!activeMemberSet.has(callerUserId)) {
      throw new AppError(403, `User ${callerUserId} is not an active member of this group`);
    }

    if (!activeMemberSet.has(data.paidByUserId)) {
      const payer = await prisma.user.findUnique({
        where: { id: data.paidByUserId },
        select: { id: true },
      });
      if (!payer) {
        throw new AppError(404, "Payer not found");
      }
      throw new AppError(403, `User ${data.paidByUserId} is not an active member of this group`);
    }

    for (const pid of uniqueIds) {
      if (!activeMemberSet.has(pid)) {
        throw new AppError(403, `User ${pid} is not an active member of this group`);
      }
    }

    const splitType = data.splitType || "EQUAL";
    const amountDecimal = new Decimal(data.amount.toFixed(2));
    const splitsData = this.calculateEqualSplits(uniqueIds, amountDecimal);

    const created = await prisma.expense.create({
      data: {
        title: data.title.trim(),
        description: data.description ? data.description.trim() : null,
        amount: amountDecimal,
        currency: group.currency,
        userId: callerUserId,
        paidById: data.paidByUserId,
        groupId: group.id,
        splitType,
        splits: {
          create: splitsData.map((s) => ({
            userId: s.userId,
            shareAmount: s.shareAmount,
          })),
        },
      },
      include: {
        user: { select: USER_SELECT },
        paidBy: { select: USER_SELECT },
        splits: {
          include: {
            user: { select: USER_SELECT },
          },
        },
      },
    });

    return this.formatExpenseDetails(created);
  }

  public static async getGroupExpenses(
    groupId: string,
    page: number = 0,
    size: number = 20,
    callerUserId: string
  ) {
    const [, totalElements, expenses] = await Promise.all([
      this.verifyActiveMember(groupId, callerUserId),
      prisma.expense.count({
        where: { groupId, deletedAt: null },
      }),
      prisma.expense.findMany({
        where: { groupId, deletedAt: null },
        include: {
          user: { select: USER_SELECT },
          paidBy: { select: USER_SELECT },
          _count: { select: { splits: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: page * size,
        take: size,
      }),
    ]);

    const totalPages = Math.ceil(totalElements / size);

    const content = expenses.map((e) => ({
      id: e.id,
      groupId: e.groupId,
      title: e.title,
      amount: Number(e.amount),
      currency: e.currency,
      paidBy: e.paidBy,
      createdBy: e.user,
      participantCount: e._count.splits,
      splitType: e.splitType,
      createdAt: e.createdAt,
    }));

    return {
      content,
      pageable: {
        pageNumber: page,
        pageSize: size,
        sort: { empty: false, sorted: true, unsorted: false },
        offset: page * size,
        paged: true,
        unpaged: false,
      },
      last: page >= totalPages - 1,
      totalElements,
      totalPages,
      size,
      number: page,
      sort: { empty: false, sorted: true, unsorted: false },
      first: page === 0,
      numberOfElements: content.length,
      empty: content.length === 0,
    };
  }

  public static async getExpenseDetails(
    groupId: string,
    expenseId: string,
    callerUserId: string
  ) {
    const [, expense] = await Promise.all([
      this.verifyActiveMember(groupId, callerUserId),
      prisma.expense.findFirst({
        where: { id: expenseId, groupId, deletedAt: null },
        include: {
          user: { select: USER_SELECT },
          paidBy: { select: USER_SELECT },
          splits: {
            include: { user: { select: USER_SELECT } },
          },
        },
      }),
    ]);

    if (!expense) {
      throw new AppError(404, "Expense not found in this group");
    }

    return this.formatExpenseDetails(expense);
  }

  private static formatExpenseDetails(expense: any) {
    const splitDtos = expense.splits.map((s: any) => ({
      id: s.id,
      userId: s.userId,
      userName: s.user.name || s.user.phoneNumber || s.user.email || "Unknown",
      shareAmount: Number(s.shareAmount),
    }));

    return {
      id: expense.id,
      groupId: expense.groupId,
      title: expense.title,
      description: expense.description,
      amount: Number(expense.amount),
      currency: expense.currency,
      paidBy: expense.paidBy,
      createdBy: expense.user,
      participantCount: splitDtos.length,
      splitType: expense.splitType,
      createdAt: expense.createdAt,
      updatedAt: expense.updatedAt,
      splits: splitDtos,
    };
  }

  public static async updateExpense(
    groupId: string,
    expenseId: string,
    data: CreateExpenseInput,
    callerUserId: string
  ) {
    if (data.amount <= 0) {
      throw new AppError(400, "Expense amount must be greater than zero");
    }

    const participantIds = data.participantIds;
    const uniqueIds = Array.from(new Set(participantIds));
    if (uniqueIds.length !== participantIds.length) {
      throw new AppError(400, "Duplicate participants are not allowed");
    }
    if (uniqueIds.length === 0) {
      throw new AppError(400, "Participants list cannot be empty");
    }

    const allRequiredMemberIds = Array.from(new Set([callerUserId, data.paidByUserId, ...uniqueIds]));

    const [expense, activeMembers] = await Promise.all([
      prisma.expense.findFirst({
        where: { id: expenseId, groupId, deletedAt: null },
        select: { id: true, userId: true },
      }),
      prisma.groupMember.findMany({
        where: {
          groupId,
          userId: { in: allRequiredMemberIds },
          status: "ACTIVE",
        },
        select: { userId: true, role: true },
      }),
    ]);

    const memberMap = new Map(activeMembers.map((m) => [m.userId, m.role]));
    const callerRole = memberMap.get(callerUserId);
    if (!callerRole) {
      throw new AppError(403, `User ${callerUserId} is not an active member of this group`);
    }

    if (!expense) {
      throw new AppError(404, "Expense not found in this group");
    }

    if (expense.userId !== callerUserId && callerRole !== "ADMIN") {
      throw new AppError(403, "Only the expense creator or group admins can edit or delete this expense");
    }

    if (!memberMap.has(data.paidByUserId)) {
      const payer = await prisma.user.findUnique({
        where: { id: data.paidByUserId },
        select: { id: true },
      });
      if (!payer) {
        throw new AppError(404, "Payer not found");
      }
      throw new AppError(403, `User ${data.paidByUserId} is not an active member of this group`);
    }

    for (const pid of uniqueIds) {
      if (!memberMap.has(pid)) {
        throw new AppError(403, `User ${pid} is not an active member of this group`);
      }
    }

    const splitType = data.splitType || "EQUAL";
    const amountDecimal = new Decimal(data.amount.toFixed(2));
    const splitsData = this.calculateEqualSplits(uniqueIds, amountDecimal);

    const updated = await prisma.$transaction(async (tx: any) => {
      await tx.expenseSplit.deleteMany({
        where: { expenseId },
      });

      return tx.expense.update({
        where: { id: expenseId },
        data: {
          title: data.title.trim(),
          description: data.description ? data.description.trim() : null,
          amount: amountDecimal,
          paidById: data.paidByUserId,
          splitType,
          updatedAt: new Date(),
          splits: {
            create: splitsData.map((s) => ({
              userId: s.userId,
              shareAmount: s.shareAmount,
            })),
          },
        },
        include: {
          user: { select: USER_SELECT },
          paidBy: { select: USER_SELECT },
          splits: {
            include: { user: { select: USER_SELECT } },
          },
        },
      });
    });

    return this.formatExpenseDetails(updated);
  }

  public static async deleteExpense(groupId: string, expenseId: string, callerUserId: string) {
    const [callerMember, expense] = await Promise.all([
      prisma.groupMember.findFirst({
        where: { groupId, userId: callerUserId, status: "ACTIVE" },
        select: { role: true },
      }),
      prisma.expense.findFirst({
        where: { id: expenseId, groupId, deletedAt: null },
        select: { id: true, userId: true },
      }),
    ]);

    if (!callerMember) {
      throw new AppError(403, `User ${callerUserId} is not an active member of this group`);
    }

    if (!expense) {
      throw new AppError(404, "Expense not found in this group");
    }

    if (expense.userId !== callerUserId && callerMember.role !== "ADMIN") {
      throw new AppError(403, "Only the expense creator or group admins can edit or delete this expense");
    }

    await prisma.expense.update({
      where: { id: expenseId },
      data: { deletedAt: new Date() },
    });
  }

  private static calculateEqualSplits(participantIds: string[], totalAmount: Decimal): { userId: string; shareAmount: Decimal }[] {
    const n = participantIds.length;
    const totalMinorUnits = Math.round(Number(totalAmount) * 100);
    const baseShareMinor = Math.floor(totalMinorUnits / n);
    const remainderMinor = totalMinorUnits % n;

    const splits = [];
    for (let i = 0; i < n; i++) {
      const currentMinor = baseShareMinor + (i < remainderMinor ? 1 : 0);
      const share = new Decimal((currentMinor / 100).toFixed(2));
      splits.push({
        userId: participantIds[i],
        shareAmount: share,
      });
    }

    return splits;
  }

  private static async verifyActiveMember(groupId: string, userId: string) {
    const member = await prisma.groupMember.findFirst({
      where: { groupId, userId, status: "ACTIVE" },
    });
    if (!member) {
      throw new AppError(403, `User ${userId} is not an active member of this group`);
    }
  }

  /**
   * Returns active (non-deleted) group expense activity within the last `days` days,
   * showing who added each expense, how much was added, and when.
   */
  public static async getGroupExpenseActivity(
    groupId: string,
    days: number = 7,
    callerUserId: string
  ) {
    await this.verifyActiveMember(groupId, callerUserId);

    const toDate = new Date();
    const fromDate = new Date(toDate.getTime() - days * 24 * 60 * 60 * 1000);

    const expenses = await prisma.expense.findMany({
      where: {
        groupId,
        deletedAt: null,
        createdAt: { gte: fromDate },
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            phoneNumber: true,
            profileImageUrl: true,
          },
        },
        paidBy: {
          select: {
            id: true,
            name: true,
            email: true,
            phoneNumber: true,
            profileImageUrl: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    const activities = expenses.map((e) => ({
      expenseId: e.id,
      title: e.title,
      amount: Number(e.amount),
      currency: e.currency,
      addedBy: e.user,
      paidBy: e.paidBy,
      addedAt: e.createdAt,
    }));

    const totalAmount = activities.reduce((sum, item) => sum + item.amount, 0);

    return {
      groupId,
      days,
      fromDate,
      toDate,
      totalCount: activities.length,
      totalAmount,
      activities,
    };
  }

  private static async verifyEditPermission(groupId: string, expense: { userId: string }, callerUserId: string) {
    if (expense.userId === callerUserId) {
      return;
    }

    const member = await prisma.groupMember.findFirst({
      where: { groupId, userId: callerUserId, status: "ACTIVE" },
    });

    if (!member || member.role !== "ADMIN") {
      throw new AppError(403, "Only the expense creator or group admins can edit or delete this expense");
    }
  }
}
