import jwt, { type JwtPayload, type SignOptions } from "jsonwebtoken";
import type { TokensResponse } from "../types/index";

type AuthUser = {
  id: string;
  phone?: string | null;
  role: string;
};

const INSECURE_JWT_DEFAULTS = new Set([
  "development-only-secret",
  "secret",
  "changeme",
]);

export function resolveJwtSecret(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const secret = env.JWT_SECRET?.trim();
  const isProd = env.NODE_ENV === "production";

  if (isProd) {
    if (!secret || INSECURE_JWT_DEFAULTS.has(secret) || secret.length < 16) {
      throw new Error(
        "FATAL: JWT_SECRET must be set to a strong secret (at least 16 characters) in production.",
      );
    }
    return secret;
  }

  return secret || "development-only-secret";
}

const JWT_SECRET = resolveJwtSecret();
const ACCESS_TOKEN_EXPIRES_IN = (process.env.JWT_ACCESS_EXPIRES_IN ||
  process.env.JWT_ACCESS_TOKEN_EXPIRES_IN ||
  process.env.JWT_EXPIRES_IN ||
  "7d") as SignOptions["expiresIn"];
const REFRESH_TOKEN_EXPIRES_IN = (process.env.JWT_REFRESH_EXPIRES_IN ||
  process.env.JWT_REFRESH_TOKEN_EXPIRES_IN ||
  process.env.REFRESH_TOKEN_EXPIRES_IN ||
  "30d") as SignOptions["expiresIn"];

export const generateTokens = (
  user: AuthUser,
  sessionId?: string,
): TokensResponse => {
  const payload = {
    id: user.id,
    sessionId,
    phone: user.phone,
    role: user.role,
  };

  return {
    accessToken: jwt.sign(payload, JWT_SECRET, {
      expiresIn: ACCESS_TOKEN_EXPIRES_IN,
    }),
    refreshToken: jwt.sign(
      { id: user.id, sessionId, type: "refresh" },
      JWT_SECRET,
      {
        expiresIn: REFRESH_TOKEN_EXPIRES_IN,
      },
    ),
    expiresIn: String(ACCESS_TOKEN_EXPIRES_IN),
    refreshExpiresIn: String(REFRESH_TOKEN_EXPIRES_IN),
  };
};

export const verifyAccessToken = (
  token: string,
): JwtPayload & { id: string; sessionId: string } =>
  jwt.verify(token, JWT_SECRET) as JwtPayload & {
    id: string;
    sessionId: string;
  };

export const verifyRefreshToken = (
  token: string,
): JwtPayload & { id: string; sessionId: string } => {
  const payload = jwt.verify(token, JWT_SECRET) as JwtPayload & {
    id: string;
    sessionId: string;
    type?: string;
  };

  if (payload.type !== "refresh") {
    throw new Error("Invalid token type");
  }

  return payload;
};
