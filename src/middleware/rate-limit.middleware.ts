import type { NextFunction, Request, RequestHandler, Response } from "express";
import { OTP_CONFIG } from "../config/constants";
import ApiResponse from "../utils/response";
import {
  getDefaultRateLimitStore,
  InMemoryRateLimitStore,
  type RateLimitStore,
} from "../services/rate-limit.store";

export type RateLimitKeyStrategy = "ip" | "user" | "user_or_ip";

export interface RateLimiterOptions {
  keyPrefix: string;
  windowSeconds: number;
  maxRequests: number;
  message?: string;
  keyBy?: RateLimitKeyStrategy;
  store?: RateLimitStore;
  now?: () => number;
}

function sanitizeKeySegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 128);
}

function resolveClientIp(req: Request): string {
  return sanitizeKeySegment(req.ip || req.socket?.remoteAddress || "unknown");
}

function resolveKey(req: Request, keyPrefix: string, keyBy: RateLimitKeyStrategy): string {
  const userId = req.user?.id ? sanitizeKeySegment(req.user.id) : null;
  if (keyBy === "user") {
    return `${keyPrefix}:u:${userId ?? resolveClientIp(req)}`;
  }
  if (keyBy === "user_or_ip") {
    return userId
      ? `${keyPrefix}:u:${userId}`
      : `${keyPrefix}:ip:${resolveClientIp(req)}`;
  }
  return `${keyPrefix}:ip:${resolveClientIp(req)}`;
}

/**
 * Create a distributed rate limiter middleware backed by RateLimitStore.
 */
export function createRateLimiter({
  keyPrefix,
  windowSeconds,
  maxRequests,
  message = "Too many requests. Please try again later.",
  keyBy = "ip",
  store,
  now,
}: RateLimiterOptions): RequestHandler {
  const customStore = store ?? (now ? new InMemoryRateLimitStore(now) : undefined);
  return async (req: Request, res: Response, next: NextFunction) => {
    const activeStore = customStore ?? getDefaultRateLimitStore();
    const key = resolveKey(req, keyPrefix, keyBy);

    try {
      const result = await activeStore.consume(key, windowSeconds, maxRequests);
      res.setHeader("X-RateLimit-Limit", String(maxRequests));
      res.setHeader("X-RateLimit-Remaining", String(result.remaining));

      if (!result.allowed) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
        return ApiResponse.error(res, {
          statusCode: 429,
          message,
          code: "RATE_LIMIT_EXCEEDED",
          errors: { retryAfterSeconds: result.retryAfterSeconds },
        });
      }

      return next();
    } catch {
      return ApiResponse.error(res, {
        statusCode: 503,
        message: "Service temporarily unavailable. Please try again shortly.",
        code: "SERVICE_UNAVAILABLE",
      });
    }
  };
}

export const otpSendIpLimiter = createRateLimiter({
  keyPrefix: "otp-send",
  windowSeconds: OTP_CONFIG.IP_SEND_WINDOW_SECONDS,
  maxRequests: OTP_CONFIG.IP_SEND_MAX_REQUESTS,
  keyBy: "ip",
  message:
    "Too many OTP requests from this IP address. Please wait before trying again.",
});

export const otpVerifyIpLimiter = createRateLimiter({
  keyPrefix: "otp-verify",
  windowSeconds: OTP_CONFIG.IP_VERIFY_WINDOW_SECONDS,
  maxRequests: OTP_CONFIG.IP_VERIFY_MAX_REQUESTS,
  keyBy: "ip",
  message:
    "Too many OTP verification attempts from this IP address. Please wait before trying again.",
});

export const refreshTokenIpLimiter = createRateLimiter({
  keyPrefix: "refresh-token",
  windowSeconds: 60,
  maxRequests: 10,
  keyBy: "ip",
  message: "Too many token refresh requests. Please try again later.",
});

export const messageSendUserLimiter = createRateLimiter({
  keyPrefix: "msg-send",
  windowSeconds: 60,
  maxRequests: 30,
  keyBy: "user",
  message: "You are sending messages too quickly. Please slow down.",
});

export const supportReportUserLimiter = createRateLimiter({
  keyPrefix: "support-report",
  windowSeconds: 300,
  maxRequests: 5,
  keyBy: "user",
  message: "Too many support reports submitted. Please try again later.",
});

export const matchSwipeUserLimiter = createRateLimiter({
  keyPrefix: "match-swipe",
  windowSeconds: 60,
  maxRequests: 60,
  keyBy: "user",
  message: "Too many swipe actions. Please slow down.",
});

export const callInitiateUserLimiter = createRateLimiter({
  keyPrefix: "call-initiate",
  windowSeconds: 60,
  maxRequests: 10,
  keyBy: "user",
  message: "Too many call attempts. Please wait a moment before calling again.",
});

export const accountDeactivateUserLimiter = createRateLimiter({
  keyPrefix: "account-deactivate",
  windowSeconds: 300,
  maxRequests: 5,
  keyBy: "user",
  message: "Too many account status requests. Please try again later.",
});
