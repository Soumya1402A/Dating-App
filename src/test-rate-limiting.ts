import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  InMemoryRateLimitStore,
  FailClosedRateLimitStore,
  resolveRateLimitStore,
} from "./services/rate-limit.store";
import { createRateLimiter } from "./middleware/rate-limit.middleware";
import { SocketService } from "./services/socket.service";

function mockReqRes(opts: {
  ip?: string;
  userId?: string;
  body?: any;
} = {}) {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let jsonBody: any = null;
  let nextCalled = false;

  const req: any = {
    ip: opts.ip ?? "203.0.113.10",
    socket: { remoteAddress: opts.ip ?? "203.0.113.10" },
    user: opts.userId ? { id: opts.userId } : undefined,
    body: opts.body ?? {},
  };

  const res: any = {
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: any) {
      jsonBody = payload;
      return this;
    },
  };

  const next = () => {
    nextCalled = true;
  };

  return {
    req,
    res,
    next,
    get statusCode() {
      return statusCode;
    },
    get jsonBody() {
      return jsonBody;
    },
    get headers() {
      return headers;
    },
    get nextCalled() {
      return nextCalled;
    },
  };
}

test("1-2. Rate-limit counter increments and resets after window expiry", async () => {
  let nowMs = 1_000_000;
  const store = new InMemoryRateLimitStore(() => nowMs);

  const r1 = await store.consume("k1", 60, 2);
  assert.equal(r1.allowed, true);
  assert.equal(r1.remaining, 1);

  const r2 = await store.consume("k1", 60, 2);
  assert.equal(r2.allowed, true);
  assert.equal(r2.remaining, 0);

  const r3 = await store.consume("k1", 60, 2);
  assert.equal(r3.allowed, false);
  assert.ok(r3.retryAfterSeconds >= 1);

  // Advance past 60s window
  nowMs += 61_000;
  const r4 = await store.consume("k1", 60, 2);
  assert.equal(r4.allowed, true);
  assert.equal(r4.count, 1);
});

test("3-4. Concurrent requests and shared-store multi-instance behavior", async () => {
  const sharedStore = new InMemoryRateLimitStore();
  // Two independent limiter instances (simulating two app instances) sharing one store
  const instanceA = createRateLimiter({
    keyPrefix: "shared-test",
    windowSeconds: 60,
    maxRequests: 3,
    keyBy: "ip",
    store: sharedStore,
  });
  const instanceB = createRateLimiter({
    keyPrefix: "shared-test",
    windowSeconds: 60,
    maxRequests: 3,
    keyBy: "ip",
    store: sharedStore,
  });

  const results = await Promise.all([
    (async () => { const c = mockReqRes({ ip: "198.51.100.1" }); await instanceA(c.req, c.res, c.next); return c.nextCalled; })(),
    (async () => { const c = mockReqRes({ ip: "198.51.100.1" }); await instanceB(c.req, c.res, c.next); return c.nextCalled; })(),
    (async () => { const c = mockReqRes({ ip: "198.51.100.1" }); await instanceA(c.req, c.res, c.next); return c.nextCalled; })(),
    (async () => { const c = mockReqRes({ ip: "198.51.100.1" }); await instanceB(c.req, c.res, c.next); return c.nextCalled; })(),
  ]);

  const allowedCount = results.filter(Boolean).length;
  assert.equal(allowedCount, 3);
});

test("5-6. Production fails closed when REDIS_URL is missing or store errors", async () => {
  const prodStore = resolveRateLimitStore({ NODE_ENV: "production" });
  assert.ok(prodStore instanceof FailClosedRateLimitStore);

  const limiter = createRateLimiter({
    keyPrefix: "prod-fail-closed",
    windowSeconds: 60,
    maxRequests: 5,
    store: prodStore,
  });

  const ctx = mockReqRes();
  await limiter(ctx.req, ctx.res, ctx.next);
  assert.equal(ctx.nextCalled, false);
  assert.equal(ctx.statusCode, 503);
  assert.equal(ctx.jsonBody.code, "SERVICE_UNAVAILABLE");
});

test("7-10, 13-16. HTTP 429, Retry-After, user isolation, and IP-based limits", async () => {
  const store = new InMemoryRateLimitStore();

  // Unauthenticated IP-based limiter (ignores req.body.userId)
  const ipLimiter = createRateLimiter({
    keyPrefix: "refresh",
    windowSeconds: 60,
    maxRequests: 2,
    keyBy: "ip",
    store,
  });

  for (let i = 0; i < 2; i++) {
    const c = mockReqRes({ ip: "192.0.2.5", body: { userId: `spoof-${i}` } });
    await ipLimiter(c.req, c.res, c.next);
    assert.equal(c.nextCalled, true);
  }
  const blockedIp = mockReqRes({ ip: "192.0.2.5", body: { userId: "spoof-other" } });
  await ipLimiter(blockedIp.req, blockedIp.res, blockedIp.next);
  assert.equal(blockedIp.nextCalled, false);
  assert.equal(blockedIp.statusCode, 429);
  assert.ok(Number(blockedIp.headers["retry-after"]) >= 1);

  // Authenticated user-based limiter isolates user A from user B
  const userLimiter = createRateLimiter({
    keyPrefix: "support",
    windowSeconds: 300,
    maxRequests: 1,
    keyBy: "user",
    store,
  });

  const u1First = mockReqRes({ ip: "192.0.2.5", userId: "user-A" });
  await userLimiter(u1First.req, u1First.res, u1First.next);
  assert.equal(u1First.nextCalled, true);

  const u1Second = mockReqRes({ ip: "192.0.2.5", userId: "user-A" });
  await userLimiter(u1Second.req, u1Second.res, u1Second.next);
  assert.equal(u1Second.nextCalled, false);
  assert.equal(u1Second.statusCode, 429);

  // User B on same IP is unaffected
  const u2First = mockReqRes({ ip: "192.0.2.5", userId: "user-B" });
  await userLimiter(u2First.req, u2First.res, u2First.next);
  assert.equal(u2First.nextCalled, true);
});

test("11-12. Socket.IO message and call flooding emits rate_limit_exceeded without disconnecting", async () => {
  const server = http.createServer();
  const io = SocketService.init(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const handlers: Record<string, (...args: any[]) => Promise<void> | void> = {};
    const socketEmits: Array<{ event: string; payload: any }> = [];
    let disconnected = false;

    const fakeSocket: any = {
      id: "sock-rl-1",
      userId: "rl-user-1",
      handshake: {},
      join: () => {},
      leave: () => {},
      emit: (event: string, payload: any) => {
        socketEmits.push({ event, payload });
      },
      to: () => ({ emit: () => {} }),
      on: (event: string, cb: (...args: any[]) => void) => {
        handlers[event] = cb;
      },
      disconnect: () => {
        disconnected = true;
      },
    };

    const connectionListeners = (io as any).listeners("connection");
    for (const listener of connectionListeners) {
      listener(fakeSocket);
    }

    // Call_user limit is 10 per 60s; send 11 calls
    for (let i = 0; i < 11; i++) {
      await handlers["call_user"]({
        receiverId: "rl-user-2",
        callId: `c-${i}`,
        callType: "audio",
        channelName: `ch-${i}`,
      });
    }

    const rateLimitEvents = socketEmits.filter((e) => e.event === "rate_limit_exceeded");
    assert.equal(rateLimitEvents.length, 1);
    assert.equal(rateLimitEvents[0].payload.event, "call_user");
    assert.equal(disconnected, false);
  } finally {
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
