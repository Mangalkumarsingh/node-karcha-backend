import { prisma } from "../prisma";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

function isExpoPushToken(token: string): boolean {
  return /^(ExponentPushToken|ExpoPushToken)\[.+\]$/.test(token);
}

export interface SendGroupExpenseNotificationParams {
  groupId: string;
  groupName: string;
  expenseId: string;
  addedByName: string;
  title: string;
  totalAmount: number;
  excludeUserId: string;
  memberShares: Record<string, number>;
}

/**
 * Send Expo push notifications to all active members of a group (excluding the creator)
 * when a new expense is added. Failures are caught and logged so they never fail the API.
 */
export async function sendGroupExpenseNotification({
  groupId,
  groupName,
  expenseId,
  addedByName,
  title,
  totalAmount,
  excludeUserId,
  memberShares,
}: SendGroupExpenseNotificationParams): Promise<void> {
  try {
    const members = await prisma.groupMember.findMany({
      where: {
        groupId,
        status: "ACTIVE",
        userId: { not: excludeUserId },
      },
      select: { userId: true },
    });

    if (members.length === 0) return;

    const memberIds = members.map((m) => m.userId);
    const deviceTokens = await prisma.deviceToken.findMany({
      where: {
        userId: { in: memberIds },
      },
      select: {
        userId: true,
        token: true,
      },
    });

    if (deviceTokens.length === 0) return;

    const messages: Array<{
      to: string;
      sound: string;
      title: string;
      body: string;
      data: Record<string, string>;
    }> = [];
    for (const dt of deviceTokens) {
      if (!isExpoPushToken(dt.token)) {
        continue;
      }

      const share = memberShares[dt.userId];
      const shareSuffix =
        share !== undefined && share > 0 ? ` • Your share: ₹${share}` : "";

      messages.push({
        to: dt.token,
        sound: "default",
        title: `${groupName}: New Expense`,
        body: `${addedByName} added ₹${totalAmount} for ${title}${shareSuffix}`,
        data: {
          type: "EXPENSE_ADDED",
          groupId,
          expenseId,
        },
      });
    }

    if (messages.length === 0) return;

    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      try {
        const res = await fetch(EXPO_PUSH_URL, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Accept-encoding": "gzip, deflate",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(chunk),
        });
        const tickets = await res.json();
        console.log("[PushService] Expo tickets:", JSON.stringify(tickets));
      } catch (chunkErr) {
        console.error("[PushService] Failed to send notification chunk:", chunkErr);
      }
    }
  } catch (err) {
    console.error("[PushService] sendGroupExpenseNotification error:", err);
  }
}
