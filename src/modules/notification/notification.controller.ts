import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authenticate } from "../../middlewares/auth.middleware";
import { prisma } from "../../prisma";

export const notificationRouter = Router();

notificationRouter.use(authenticate);

const registerTokenSchema = z.object({
  token: z.string().min(1, "Push token is required"),
  platform: z.enum(["android", "ios"]),
});

notificationRouter.post(
  "/register-token",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { token, platform } = registerTokenSchema.parse(req.body);
      const userId = req.user!.id;

      const deviceToken = await prisma.deviceToken.upsert({
        where: { token },
        update: {
          userId,
          platform,
        },
        create: {
          userId,
          token,
          platform,
        },
      });

      res.status(200).json({
        id: deviceToken.id,
        token: deviceToken.token,
        platform: deviceToken.platform,
        updatedAt: deviceToken.updatedAt,
      });
    } catch (error) {
      next(error);
    }
  }
);
