import { Prisma } from "../../generated/client";
import { prisma } from "../../prisma";
import { BalanceService } from "./balance.service";
import { AppError } from "../../errors/AppError";

export class ExpenseGroupService {
  public static async createGroup(
    creatorUserId: string,
    data: { name: string; description?: string; currency?: string }
  ) {
    const creator = await prisma.user.findUnique({
      where: { id: creatorUserId },
      select: { id: true },
    });

    if (!creator) {
      throw new AppError(404, "User not found");
    }

    const currency = data.currency && data.currency.trim() ? data.currency.trim().toUpperCase() : "INR";

    const group = await prisma.expenseGroup.create({
      data: {
        name: data.name.trim(),
        description: data.description ? data.description.trim() : null,
        currency,
        createdById: creatorUserId,
        members: {
          create: {
            userId: creatorUserId,
            role: "ADMIN",
            status: "ACTIVE",
          },
        },
      },
    });

    return {
      id: group.id,
      name: group.name,
      description: group.description,
      currency: group.currency,
      memberCount: 1,
      totalExpenses: 0.0,
      myNetBalance: 0.0,
      createdAt: group.createdAt,
    };
  }

  public static async getMyGroups(userId: string) {
    const memberships = await prisma.groupMember.findMany({
      where: {
        userId,
        status: "ACTIVE",
        group: {
          archivedAt: null,
        },
      },
      select: {
        group: {
          select: {
            id: true,
            name: true,
            description: true,
            currency: true,
            createdAt: true,
          },
        },
      },
    });

    if (memberships.length === 0) {
      return [];
    }

    const groups = memberships.map((m) => m.group);
    const groupIds = groups.map((g) => g.id);

    const [
      memberCounts,
      expenseTotals,
      paidByUserTotals,
      userSplitTotals,
      sentSettlementTotals,
      receivedSettlementTotals,
    ] = await Promise.all([
      prisma.groupMember.groupBy({
        by: ["groupId"],
        where: { groupId: { in: groupIds }, status: "ACTIVE" },
        _count: { _all: true },
      }),
      prisma.expense.groupBy({
        by: ["groupId"],
        where: { groupId: { in: groupIds }, deletedAt: null },
        _sum: { amount: true },
      }),
      prisma.expense.groupBy({
        by: ["groupId"],
        where: { groupId: { in: groupIds }, paidById: userId, deletedAt: null },
        _sum: { amount: true },
      }),
      prisma.$queryRaw<{ group_id: string; total_share: any }[]>`
        SELECT e.group_id::text AS group_id, COALESCE(SUM(es.share_amount), 0) AS total_share
        FROM expense_splits es
        INNER JOIN expenses e ON e.id = es.expense_id
        WHERE es.user_id = ${userId}::uuid
          AND e.group_id IN (${Prisma.join(groupIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND e.deleted_at IS NULL
        GROUP BY e.group_id
      `,
      prisma.settlement.groupBy({
        by: ["groupId"],
        where: { groupId: { in: groupIds }, fromUserId: userId, status: "CONFIRMED" },
        _sum: { amount: true },
      }),
      prisma.settlement.groupBy({
        by: ["groupId"],
        where: { groupId: { in: groupIds }, toUserId: userId, status: "CONFIRMED" },
        _sum: { amount: true },
      }),
    ]);

    const memberCountMap = new Map(memberCounts.map((r) => [r.groupId, r._count._all]));
    const totalExpenseMap = new Map(expenseTotals.map((r) => [r.groupId!, Number(r._sum.amount ?? 0)]));
    const paidMap = new Map(paidByUserTotals.map((r) => [r.groupId!, Number(r._sum.amount ?? 0)]));
    const shareMap = new Map(userSplitTotals.map((r) => [r.group_id, Number(r.total_share ?? 0)]));
    const sentMap = new Map(sentSettlementTotals.map((r) => [r.groupId, Number(r._sum.amount ?? 0)]));
    const receivedMap = new Map(receivedSettlementTotals.map((r) => [r.groupId, Number(r._sum.amount ?? 0)]));

    return groups.map((group) => {
      const totalExpenses = totalExpenseMap.get(group.id) ?? 0;
      const totalPaid = paidMap.get(group.id) ?? 0;
      const totalShare = shareMap.get(group.id) ?? 0;
      const totalSent = sentMap.get(group.id) ?? 0;
      const totalReceived = receivedMap.get(group.id) ?? 0;
      const myNetBalance = Number((totalPaid - totalShare + totalSent - totalReceived).toFixed(2));

      return {
        id: group.id,
        name: group.name,
        description: group.description,
        currency: group.currency,
        memberCount: memberCountMap.get(group.id) ?? 0,
        totalExpenses: Number(totalExpenses.toFixed(2)),
        myNetBalance,
        createdAt: group.createdAt,
      };
    });
  }

  public static async getGroupDetails(groupId: string, userId: string) {
    const [group, members, expenseAgg, myNetBalance] = await Promise.all([
      prisma.expenseGroup.findFirst({
        where: { id: groupId, archivedAt: null },
      }),
      prisma.groupMember.findMany({
        where: { groupId, status: "ACTIVE" },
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
        },
      }),
      prisma.expense.aggregate({
        where: { groupId, deletedAt: null },
        _sum: { amount: true },
      }),
      BalanceService.calculateUserNetBalance(groupId, userId),
    ]);

    if (!group) {
      throw new AppError(404, "Group not found");
    }

    const isMember = members.some((m) => m.userId === userId);
    if (!isMember) {
      throw new AppError(403, "You do not have access to this group");
    }

    const totalExpenses = Number(expenseAgg._sum.amount ?? 0);

    const memberDtos = members.map((m) => ({
      id: m.id,
      groupId: m.groupId,
      userId: m.userId,
      role: m.role,
      status: m.status,
      joinedAt: m.joinedAt,
      user: m.user,
    }));

    return {
      id: group.id,
      name: group.name,
      description: group.description,
      currency: group.currency,
      createdById: group.createdById,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
      members: memberDtos,
      totalExpenses: Number(totalExpenses.toFixed(2)),
      myNetBalance,
    };
  }

  public static async updateGroup(
    groupId: string,
    callerUserId: string,
    data: { name?: string; description?: string; currency?: string }
  ) {
    const [group, callerMember] = await Promise.all([
      prisma.expenseGroup.findFirst({
        where: { id: groupId, archivedAt: null },
      }),
      prisma.groupMember.findFirst({
        where: { groupId, userId: callerUserId, status: "ACTIVE" },
        select: { role: true },
      }),
    ]);

    if (!group) {
      throw new AppError(404, "Group not found");
    }

    if (!callerMember || callerMember.role !== "ADMIN") {
      throw new AppError(403, "Only group admins can update group details");
    }

    const currency = data.currency && data.currency.trim() ? data.currency.trim().toUpperCase() : group.currency;

    const [updated, memberCount, expenseAgg, myNetBalance] = await Promise.all([
      prisma.expenseGroup.update({
        where: { id: groupId },
        data: {
          ...(data.name ? { name: data.name.trim() } : {}),
          ...(data.description !== undefined ? { description: data.description ? data.description.trim() : null } : {}),
          currency,
          updatedAt: new Date(),
        },
      }),
      prisma.groupMember.count({
        where: { groupId, status: "ACTIVE" },
      }),
      prisma.expense.aggregate({
        where: { groupId, deletedAt: null },
        _sum: { amount: true },
      }),
      BalanceService.calculateUserNetBalance(group.id, callerUserId),
    ]);

    const totalExpenses = Number(expenseAgg._sum.amount ?? 0);

    return {
      id: updated.id,
      name: updated.name,
      description: updated.description,
      currency: updated.currency,
      memberCount,
      totalExpenses: Number(totalExpenses.toFixed(2)),
      myNetBalance,
      createdAt: updated.createdAt,
    };
  }

  public static async archiveGroup(groupId: string, callerUserId: string) {
    const [group, callerMember] = await Promise.all([
      prisma.expenseGroup.findFirst({
        where: { id: groupId, archivedAt: null },
        select: { id: true },
      }),
      prisma.groupMember.findFirst({
        where: { groupId, userId: callerUserId, status: "ACTIVE" },
        select: { role: true },
      }),
    ]);

    if (!group) {
      throw new AppError(404, "Group not found");
    }

    if (!callerMember || callerMember.role !== "ADMIN") {
      throw new AppError(403, "Only group admins can archive this group");
    }

    await prisma.expenseGroup.update({
      where: { id: groupId },
      data: { archivedAt: new Date() },
    });
  }
}
