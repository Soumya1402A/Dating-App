import type { CorsOptions } from "cors";

/**
 * Parse CORS_ALLOWED_ORIGINS into a normalized Set of allowed origins.
 * In production, fails safely (empty allowlist -> rejects all cross-origin requests)
 * if CORS_ALLOWED_ORIGINS is missing or empty.
 */
export function parseAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const raw = env.CORS_ALLOWED_ORIGINS?.trim();
  if (!raw) {
    return new Set<string>();
  }

  return new Set(
    raw
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0 && origin !== "*"),
  );
}

/**
 * Shared origin validator for both Express CORS and Socket.IO CORS.
 * - Allows requests with no Origin header (e.g. native mobile apps, curl, same-origin).
 * - In non-production, if CORS_ALLOWED_ORIGINS is unset, allows localhost/any origin for local dev.
 * - In production, strictly enforces CORS_ALLOWED_ORIGINS (rejects all if missing/empty).
 */
export function createCorsOriginValidator(
  env: NodeJS.ProcessEnv = process.env,
): (
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void,
) => void {
  const allowedOrigins = parseAllowedOrigins(env);
  const isProd = env.NODE_ENV === "production";

  return (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }

    if (!isProd && allowedOrigins.size === 0) {
      return callback(null, true);
    }

    if (allowedOrigins.has(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`CORS origin not allowed: ${origin}`), false);
  };
}

export function createExpressCorsOptions(
  env: NodeJS.ProcessEnv = process.env,
): CorsOptions {
  return {
    origin: createCorsOriginValidator(env),
    credentials: false,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  };
}
