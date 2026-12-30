import crypto from "crypto";
import bcrypt from "bcryptjs";
import { prisma } from "../../prisma";
import { PhoneUtil } from "../../utils/phone.util";
import { EmailUtil } from "../../utils/email.util";
import { EmailService } from "../../utils/email.service";
import { BalanceService } from "./balance.service";
import { AppError } from "../../errors/AppError";

export interface InviteMemberParams {
  email?: string;
  phoneNumber?: string;
}

export class GroupMemberService {
  public static async inviteMember(
    groupId: string,
    params: InviteMemberParams,
    inviterUserId: string
  ) {
    const { email, phoneNumber } = params;

    if (!email && !phoneNumber) {
      throw new AppError(400, "Either email or phoneNumber must be provided");
    }

    const group = await prisma.expenseGroup.findFirst({
      where: { id: groupId, archivedAt: null },
    });

    if (!group) {
      throw new AppError(404, "Group not found");
    }

    const isMember = await prisma.groupMember.findFirst({
      where: { groupId, userId: inviterUserId, status: "ACTIVE" },
    });

    if (!isMember) {
      throw new AppError(403, "You must be an active member to invite others");
    }

    const inviter = await prisma.user.findUnique({
      where: { id: inviterUserId },
    });

    if (!inviter) {
      throw new AppError(404, "User not found");
    }

    const normalizedEmail = email ? EmailUtil.normalizeEmail(email) : null;
    const normalizedPhone = phoneNumber ? PhoneUtil.normalizePhoneNumber(phoneNumber) : null;

    // Check if user is already an active member by email or phone
    const alreadyActive = await prisma.groupMember.findFirst({
      where: {
        groupId,
        status: "ACTIVE",
        user: {
          OR: [
            ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
            ...(normalizedPhone ? [{ phoneNumber: normalizedPhone }] : []),
          ],
        },
      },
    });

    if (alreadyActive) {
      throw new AppError(409, "User is already an active member of this group");
    }

    const now = new Date();

    // Check pending, unexpired invitation
    const pendingInvitation = await prisma.groupInvitation.findFirst({
      where: {
        groupId,
        status: "PENDING",
        expiresAt: { gt: now },
        OR: [
          ...(normalizedEmail ? [{ invitedEmail: normalizedEmail }] : []),
          ...(normalizedPhone ? [{ invitedPhoneNumber: normalizedPhone }] : []),
        ],
      },
    });

    if (pendingInvitation) {
      throw new AppError(409, "A pending invitation already exists for this contact");
    }

    // Try finding an existing user by email or phone
    const invitedUser = await prisma.user.findFirst({
      where: {
        OR: [
          ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
          ...(normalizedPhone ? [{ phoneNumber: normalizedPhone }] : []),
        ],
      },
    });

    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); // 7 days

    const invitation = await prisma.groupInvitation.create({
      data: {
        groupId,
        invitedEmail: normalizedEmail,
        invitedPhoneNumber: normalizedPhone,
        invitedUserId: invitedUser ? invitedUser.id : null,
        invitedById: inviterUserId,
        status: "PENDING",
        expiresAt,
      },
      include: {
        group: true,
        invitedUser: true,
        invitedBy: true,
      },
    });

    return {
      id: invitation.id,
      groupId: invitation.groupId,
      groupName: invitation.group.name,
      invitedEmail: invitation.invitedEmail,
      invitedPhoneNumber: invitation.invitedPhoneNumber,
      invitedUser: invitation.invitedUser
        ? {
            id: invitation.invitedUser.id,
            name: invitation.invitedUser.name,
            email: invitation.invitedUser.email,
            phoneNumber: invitation.invitedUser.phoneNumber,
            profileImageUrl: invitation.invitedUser.profileImageUrl,
          }
        : null,
      invitedBy: {
        id: invitation.invitedBy.id,
        name: invitation.invitedBy.name,
        email: invitation.invitedBy.email,
        phoneNumber: invitation.invitedBy.phoneNumber,
        profileImageUrl: invitation.invitedBy.profileImageUrl,
      },
      status: invitation.status,
      createdAt: invitation.createdAt,
      expiresAt: invitation.expiresAt,
    };
  }

  public static async getGroupMembers(groupId: string, callerUserId: string) {
    const members = await prisma.groupMember.findMany({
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
    });

    if (!members.some((m) => m.userId === callerUserId)) {
      throw new AppError(403, "You do not have access to this group");
    }

    return members.map((m) => ({
      id: m.id,
      groupId: m.groupId,
      userId: m.userId,
      role: m.role,
      status: m.status,
      joinedAt: m.joinedAt,
      user: m.user,
    }));
  }

  public static async removeMember(
    groupId: string,
    memberUserId: string,
    callerUserId: string
  ) {
    const isSelf = callerUserId === memberUserId;

    const [callerMember, targetMember, netBalance] = await Promise.all([
      isSelf
        ? Promise.resolve(null)
        : prisma.groupMember.findFirst({
            where: { groupId, userId: callerUserId, status: "ACTIVE" },
            select: { role: true },
          }),
      prisma.groupMember.findFirst({
        where: { groupId, userId: memberUserId, status: "ACTIVE" },
        select: { id: true },
      }),
      BalanceService.calculateUserNetBalance(groupId, memberUserId),
    ]);

    if (!isSelf && (!callerMember || callerMember.role !== "ADMIN")) {
      throw new AppError(403, "Only group admins can remove other members");
    }

    if (!targetMember) {
      throw new AppError(404, "Member not found in this group");
    }

    if (Math.abs(netBalance) > 0.01) {
      throw new AppError(
        400,
        `Cannot leave or remove member with non-zero balance (${netBalance}). Settle all debts first.`
      );
    }

    await prisma.groupMember.update({
      where: { id: targetMember.id },
      data: { status: isSelf ? "INACTIVE" : "REMOVED" },
    });
  }

  public static async acceptInvitation(invitationId: string, callerUserId: string) {
    const user = await prisma.user.findUnique({
      where: { id: callerUserId },
    });

    if (!user) {
      throw new AppError(404, "User not found");
    }

    const invitation = await prisma.groupInvitation.findUnique({
      where: { id: invitationId },
    });

    if (!invitation) {
      throw new AppError(404, "Invitation not found");
    }

    if (invitation.status !== "PENDING") {
      throw new AppError(400, `Invitation is already ${invitation.status.toLowerCase()}`);
    }

    if (new Date().getTime() > invitation.expiresAt.getTime()) {
      await prisma.groupInvitation.update({
        where: { id: invitationId },
        data: { status: "EXPIRED" },
      });
      throw new AppError(400, "Invitation has expired");
    }

    const emailMatches = user.email && invitation.invitedEmail && user.email.toLowerCase() === invitation.invitedEmail.toLowerCase();
    const phoneMatches = user.phoneNumber && invitation.invitedPhoneNumber && user.phoneNumber === invitation.invitedPhoneNumber;
    const userMatches = invitation.invitedUserId === callerUserId;

    if (!emailMatches && !phoneMatches && !userMatches) {
      throw new AppError(403, "This invitation was sent to a different user/contact");
    }

    await prisma.groupInvitation.update({
      where: { id: invitationId },
      data: {
        status: "ACCEPTED",
        invitedUserId: callerUserId,
      },
    });

    const existingMember = await prisma.groupMember.findFirst({
      where: { groupId: invitation.groupId, userId: callerUserId },
    });

    if (existingMember) {
      await prisma.groupMember.update({
        where: { id: existingMember.id },
        data: { status: "ACTIVE", joinedAt: new Date() },
      });
    } else {
      await prisma.groupMember.create({
        data: {
          groupId: invitation.groupId,
          userId: callerUserId,
          role: "MEMBER",
          status: "ACTIVE",
        },
      });
    }
  }

  public static async rejectInvitation(invitationId: string, callerUserId: string) {
    const user = await prisma.user.findUnique({
      where: { id: callerUserId },
    });

    if (!user) {
      throw new AppError(404, "User not found");
    }

    const invitation = await prisma.groupInvitation.findUnique({
      where: { id: invitationId },
    });

    if (!invitation) {
      throw new AppError(404, "Invitation not found");
    }

    const emailMatches = user.email && invitation.invitedEmail && user.email.toLowerCase() === invitation.invitedEmail.toLowerCase();
    const phoneMatches = user.phoneNumber && invitation.invitedPhoneNumber && user.phoneNumber === invitation.invitedPhoneNumber;
    const userMatches = invitation.invitedUserId === callerUserId;

    if (!emailMatches && !phoneMatches && !userMatches) {
      throw new AppError(403, "This invitation was sent to a different user/contact");
    }

    await prisma.groupInvitation.update({
      where: { id: invitationId },
      data: { status: "REJECTED" },
    });
  }

  public static async getMyPendingInvitations(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new AppError(404, "User not found");
    }

    const now = new Date();

    const invitations = await prisma.groupInvitation.findMany({
      where: {
        status: "PENDING",
        expiresAt: { gt: now },
        OR: [
          { invitedUserId: userId },
          ...(user.email ? [{ invitedEmail: user.email.toLowerCase() }] : []),
          ...(user.phoneNumber ? [{ invitedPhoneNumber: user.phoneNumber }] : []),
        ],
      },
      include: {
        group: true,
        invitedUser: true,
        invitedBy: true,
      },
      orderBy: { createdAt: "desc" },
    });

    return invitations.map((inv: any) => ({
      id: inv.id,
      groupId: inv.groupId,
      groupName: inv.group.name,
      invitedEmail: inv.invitedEmail,
      invitedPhoneNumber: inv.invitedPhoneNumber,
      invitedUser: inv.invitedUser
        ? {
            id: inv.invitedUser.id,
            name: inv.invitedUser.name,
            email: inv.invitedUser.email,
            phoneNumber: inv.invitedUser.phoneNumber,
            profileImageUrl: inv.invitedUser.profileImageUrl,
          }
        : null,
      invitedBy: {
        id: inv.invitedBy.id,
        name: inv.invitedBy.name,
        email: inv.invitedBy.email,
        phoneNumber: inv.invitedBy.phoneNumber,
        profileImageUrl: inv.invitedBy.profileImageUrl,
      },
      status: inv.status,
      createdAt: inv.createdAt,
      expiresAt: inv.expiresAt,
    }));
  }

  private static async ensureGroupAndActiveMember(groupId: string, userId: string) {
    const group = await prisma.expenseGroup.findFirst({
      where: { id: groupId, archivedAt: null },
    });
    if (!group) {
      throw new AppError(404, "Group not found");
    }

    const isMember = await prisma.groupMember.findFirst({
      where: { groupId, userId, status: "ACTIVE" },
    });
    if (!isMember) {
      throw new AppError(403, "You must be an active member of this group");
    }

    return group;
  }

  private static async upsertActiveGroupMember(groupId: string, userId: string) {
    const existing = await prisma.groupMember.findFirst({
      where: { groupId, userId },
    });

    if (existing) {
      if (existing.status === "ACTIVE") {
        throw new AppError(409, "User is already an active member of this group");
      }
      return prisma.groupMember.update({
        where: { id: existing.id },
        data: { status: "ACTIVE", role: "MEMBER" },
        include: { user: true },
      });
    }

    return prisma.groupMember.create({
      data: {
        groupId,
        userId,
        role: "MEMBER",
        status: "ACTIVE",
      },
      include: { user: true },
    });
  }

  public static async requestMemberEmailOtp(
    groupId: string,
    emailInput: string,
    inviterUserId: string,
    clientIp?: string
  ) {
    await this.ensureGroupAndActiveMember(groupId, inviterUserId);

    const email = EmailUtil.normalizeEmail(emailInput);
    if (!email || !EmailUtil.isValidEmail(email)) {
      throw new AppError(400, "Invalid email address");
    }

    const alreadyActive = await prisma.groupMember.findFirst({
      where: {
        groupId,
        status: "ACTIVE",
        user: { email },
      },
    });
    if (alreadyActive) {
      throw new AppError(409, "User is already an active member of this group");
    }

    // Check if this email belongs to an existing verified friend
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      const friendship = await prisma.friendship.findUnique({
        where: {
          userId_friendId: {
            userId: inviterUserId,
            friendId: existingUser.id,
          },
        },
      });

      if (friendship) {
        return {
          requiresOtp: false,
          alreadyFriend: true,
          friend: {
            id: existingUser.id,
            name: existingUser.name,
            email: existingUser.email,
            phoneNumber: existingUser.phoneNumber,
            profileImageUrl: existingUser.profileImageUrl,
          },
          message: "User is already in your friend list. You can add them directly without OTP.",
        };
      }
    }

    const expirySeconds = parseInt(process.env.EMAIL_OTP_EXPIRY_SECONDS || "300", 10);
    const resendCooldownSeconds = parseInt(process.env.EMAIL_OTP_RESEND_SECONDS || "60", 10);
    const now = new Date();

    const existingChallenge = await prisma.emailOtpChallenge.findFirst({
      where: {
        email,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: "desc" },
    });

    if (existingChallenge) {
      const timeSinceLastSent = (now.getTime() - existingChallenge.lastSentAt.getTime()) / 1000;
      if (timeSinceLastSent < resendCooldownSeconds) {
        throw new AppError(
          429,
          `Please wait ${Math.ceil(resendCooldownSeconds - timeSinceLastSent)} seconds before requesting another code`
        );
      }
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(now.getTime() + expirySeconds * 1000);

    await prisma.emailOtpChallenge.deleteMany({ where: { email } });

    await prisma.emailOtpChallenge.create({
      data: {
        email,
        otpHash,
        attempts: 0,
        expiresAt,
        lastSentAt: now,
        ipAddress: clientIp || null,
      },
    });

    await EmailService.sendOtpEmail({
      to: email,
      otp,
      expiresInMinutes: Math.round(expirySeconds / 60),
    });

    return {
      requiresOtp: true,
      alreadyFriend: false,
      message: "Verification code sent to email",
      expiresInSeconds: expirySeconds,
      resendAfterSeconds: resendCooldownSeconds,
    };
  }

  public static async verifyAndAddMemberByEmail(
    groupId: string,
    emailInput: string,
    otp: string,
    inviterUserId: string,
    name?: string
  ) {
    await this.ensureGroupAndActiveMember(groupId, inviterUserId);

    const email = EmailUtil.normalizeEmail(emailInput);
    if (!email || !EmailUtil.isValidEmail(email)) {
      throw new AppError(400, "Invalid email address");
    }
    if (!otp || !otp.trim()) {
      throw new AppError(400, "OTP is required");
    }

    const now = new Date();
    const maxAttempts = parseInt(process.env.EMAIL_OTP_MAX_ATTEMPTS || "5", 10);

    const challenge = await prisma.emailOtpChallenge.findFirst({
      where: {
        email,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: "desc" },
    });

    if (!challenge || challenge.attempts >= maxAttempts) {
      throw new AppError(401, "Invalid or expired OTP");
    }

    const isMatch = await bcrypt.compare(otp.trim(), challenge.otpHash);
    if (!isMatch) {
      await prisma.emailOtpChallenge.update({
        where: { id: challenge.id },
        data: { attempts: challenge.attempts + 1 },
      });
      throw new AppError(401, "Invalid or expired OTP");
    }

    await prisma.emailOtpChallenge.deleteMany({ where: { email } });

    let memberUser = await prisma.user.findUnique({ where: { email } });
    if (!memberUser) {
      memberUser = await prisma.user.create({
        data: {
          email,
          emailVerified: true,
          name: name?.trim() || null,
        },
      });
    } else if (!memberUser.emailVerified) {
      memberUser = await prisma.user.update({
        where: { id: memberUser.id },
        data: { emailVerified: true },
      });
    }

    const membership = await this.upsertActiveGroupMember(groupId, memberUser.id);

    if (inviterUserId !== memberUser.id) {
      await prisma.friendship.upsert({
        where: {
          userId_friendId: {
            userId: inviterUserId,
            friendId: memberUser.id,
          },
        },
        update: {},
        create: {
          userId: inviterUserId,
          friendId: memberUser.id,
        },
      });
    }

    return {
      member: {
        userId: membership.user.id,
        name: membership.user.name,
        email: membership.user.email,
        phoneNumber: membership.user.phoneNumber,
        profileImageUrl: membership.user.profileImageUrl,
        role: membership.role,
        joinedAt: membership.joinedAt,
      },
      addedToFriendList: inviterUserId !== memberUser.id,
    };
  }

  public static async addFriendToGroup(
    groupId: string,
    friendUserId: string,
    callerUserId: string
  ) {
    await this.ensureGroupAndActiveMember(groupId, callerUserId);

    const friendship = await prisma.friendship.findUnique({
      where: {
        userId_friendId: {
          userId: callerUserId,
          friendId: friendUserId,
        },
      },
      include: { friend: true },
    });

    if (!friendship) {
      throw new AppError(
        403,
        "User is not in your friend list. Please verify via email OTP first."
      );
    }

    const membership = await this.upsertActiveGroupMember(groupId, friendUserId);

    return {
      member: {
        userId: membership.user.id,
        name: membership.user.name,
        email: membership.user.email,
        phoneNumber: membership.user.phoneNumber,
        profileImageUrl: membership.user.profileImageUrl,
        role: membership.role,
        joinedAt: membership.joinedAt,
      },
    };
  }

  public static async getFriends(userId: string) {
    const friendships = await prisma.friendship.findMany({
      where: { userId },
      include: {
        friend: {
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

    return friendships.map((f) => ({
      ...f.friend,
      addedAt: f.createdAt,
    }));
  }

  public static async addFriendByQr(callerUserId: string, friendUserId: string) {
    if (callerUserId === friendUserId) {
      throw new AppError(400, "You cannot add yourself as a friend");
    }

    const friend = await prisma.user.findUnique({
      where: { id: friendUserId },
      select: {
        id: true,
        name: true,
        email: true,
        phoneNumber: true,
        profileImageUrl: true,
      },
    });

    if (!friend) {
      throw new AppError(404, "User not found");
    }

    const friendship = await prisma.friendship.upsert({
      where: {
        userId_friendId: {
          userId: callerUserId,
          friendId: friendUserId,
        },
      },
      update: {},
      create: {
        userId: callerUserId,
        friendId: friendUserId,
      },
    });

    return {
      friend: {
        ...friend,
        addedAt: friendship.createdAt,
      },
    };
  }
}
