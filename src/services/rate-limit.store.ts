import Redis from "ioredis";

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimitStore {
  consume(
    key: string,
    windowSeconds: number,
    maxRequests: number,
  ): Promise<RateLimitResult>;
  close?(): Promise<void>;
}

const ATOMIC_FIXED_WINDOW_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl < 0 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return {current, pttl}
`;

export class RedisRateLimitStore implements RateLimitStore {
  private client: Redis;

  constructor(redisUrl: string) {
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: true,
    });
  }

  async consume(
    key: string,
    windowSeconds: number,
    maxRequests: number,
  ): Promise<RateLimitResult> {
    const windowMs = Math.max(1, windowSeconds) * 1000;
    if (this.client.status === "wait") {
      await this.client.connect();
    }

    const res = (await this.client.eval(
      ATOMIC_FIXED_WINDOW_LUA,
      1,
      `rl:${key}`,
      String(windowMs),
    )) as [number, number];

    const count = Number(res[0]);
    const pttl = Math.max(1, Number(res[1]));
    const allowed = count <= maxRequests;

    return {
      allowed,
      count,
      remaining: Math.max(0, maxRequests - count),
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(pttl / 1000)),
    };
  }

  async close(): Promise<void> {
    await this.client.quit();
  }
}

interface BucketEntry {
  count: number;
  resetAtMs: number;
}

export class InMemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, BucketEntry>();
  private now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
    const cleanupTimer = setInterval(() => {
      const currentMs = this.now();
      for (const [key, entry] of this.buckets.entries()) {
        if (entry.resetAtMs <= currentMs) {
          this.buckets.delete(key);
        }
      }
    }, 60 * 1000);
    cleanupTimer.unref();
  }

  async consume(
    key: string,
    windowSeconds: number,
    maxRequests: number,
  ): Promise<RateLimitResult> {
    const windowMs = Math.max(1, windowSeconds) * 1000;
    const currentMs = this.now();
    const existing = this.buckets.get(key);

    if (!existing || existing.resetAtMs <= currentMs) {
      this.buckets.set(key, { count: 1, resetAtMs: currentMs + windowMs });
      return {
        allowed: true,
        count: 1,
        remaining: Math.max(0, maxRequests - 1),
        retryAfterSeconds: 0,
      };
    }

    existing.count += 1;
    const allowed = existing.count <= maxRequests;
    const retryAfterSeconds = allowed
      ? 0
      : Math.max(1, Math.ceil((existing.resetAtMs - currentMs) / 1000));

    return {
      allowed,
      count: existing.count,
      remaining: Math.max(0, maxRequests - existing.count),
      retryAfterSeconds,
    };
  }
}

export class FailClosedRateLimitStore implements RateLimitStore {
  private reason: string;

  constructor(reason = "Distributed rate-limit store is unavailable") {
    this.reason = reason;
  }

  async consume(): Promise<RateLimitResult> {
    throw new Error(this.reason);
  }
}

let defaultStore: RateLimitStore | null = null;

export function resolveRateLimitStore(
  env: NodeJS.ProcessEnv = process.env,
): RateLimitStore {
  const redisUrl = env.REDIS_URL?.trim();
  if (redisUrl) {
    return new RedisRateLimitStore(redisUrl);
  }

  if (env.NODE_ENV === "production") {
    return new FailClosedRateLimitStore(
      "REDIS_URL is required for distributed rate limiting in production",
    );
  }

  return new InMemoryRateLimitStore();
}

export function getDefaultRateLimitStore(): RateLimitStore {
  if (!defaultStore) {
    defaultStore = resolveRateLimitStore();
  }
  return defaultStore;
}
