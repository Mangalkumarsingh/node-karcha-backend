import type { ExpoPushMessage } from "expo-server-sdk";
import { prisma } from "../prisma";

let expoInstance: any = null;
let ExpoClass: any = null;

async function getExpo() {
  if (!expoInstance) {
    const dynamicImport = new Function("specifier", "return import(specifier)");
    const mod = (await dynamicImport("expo-server-sdk")) as any;
    ExpoClass = mod.default ?? mod.Expo;
    expoInstance = new ExpoClass();
  }
  return { expo: expoInstance, Expo: ExpoClass };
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

    const { expo, Expo } = await getExpo();

    const messages: ExpoPushMessage[] = [];
    for (const dt of deviceTokens) {
      if (!Expo.isExpoPushToken(dt.token)) {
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

    const chunks = expo.chunkPushNotifications(messages);
    for (const chunk of chunks) {
      try {
        const tickets = await expo.sendPushNotificationsAsync(chunk);
        console.log("[PushService] Expo tickets:", JSON.stringify(tickets));
      } catch (chunkErr) {
        console.error("[PushService] Failed to send notification chunk:", chunkErr);
      }
    }
  } catch (err) {
    console.error("[PushService] sendGroupExpenseNotification error:", err);
  }
}
