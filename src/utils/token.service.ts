import jwt from "jsonwebtoken";
import { AppError } from "../errors/AppError";

const JWT_SECRET = process.env.JWT_SECRET || "default-secret-key-32-chars-long";
const JWT_ISSUER = process.env.JWT_ISSUER || "expense-app";

const DEFAULT_JWT_EXPIRES_IN_SECONDS = 900; // 15 mins (seconds)

/**
 * Parses a duration string (e.g. "60d", "12h", "15m", "900") into seconds.
 * Falls back to DEFAULT_JWT_EXPIRES_IN_SECONDS if unset or invalid.
 */
function parseExpiresInSeconds(rawValue?: string): number {
  if (!rawValue) return DEFAULT_JWT_EXPIRES_IN_SECONDS;

  const trimmed = rawValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds : DEFAULT_JWT_EXPIRES_IN_SECONDS;
  }

  const match = /^(\d+)\s*([smhdw])$/i.exec(trimmed);
  if (!match) return DEFAULT_JWT_EXPIRES_IN_SECONDS;

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 604800,
  };

  return amount > 0 ? amount * multipliers[unit] : DEFAULT_JWT_EXPIRES_IN_SECONDS;
}

const JWT_EXPIRES_IN = parseExpiresInSeconds(process.env.JWT_EXPIRES_IN);

export class TokenService {
  public static generateAccessToken(userId: string): { accessToken: string; expiresIn: number } {
    const token = jwt.sign(
      {
        sub: userId,
        userId: userId,
      },
      JWT_SECRET,
      {
        issuer: JWT_ISSUER,
        expiresIn: JWT_EXPIRES_IN,
      }
    );

    return {
      accessToken: token,
      expiresIn: JWT_EXPIRES_IN,
    };
  }

  public static verifyAccessToken(token: string): { sub: string; userId: string } {
    try {
      const decoded = jwt.verify(token, JWT_SECRET, {
        issuer: JWT_ISSUER,
      }) as any;

      if (!decoded.sub && !decoded.userId) {
        throw new AppError(401, "Invalid JWT subject");
      }

      return {
        sub: decoded.sub || decoded.userId,
        userId: decoded.userId || decoded.sub,
      };
    } catch (err: any) {
      throw new AppError(401, "Authentication required");
    }
  }
}
