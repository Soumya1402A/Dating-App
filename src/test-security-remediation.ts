import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { resolveJwtSecret, generateTokens } from "./utils/jwt";
import { createCorsOriginValidator, parseAllowedOrigins } from "./config/cors";
import { SocketService } from "./services/socket.service";

function createTestServer() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  const io = SocketService.init(server);
  return { server, io };
}

test("8. Missing or insecure JWT_SECRET fails in production", () => {
  assert.throws(
    () => resolveJwtSecret({ NODE_ENV: "production" }),
    /FATAL: JWT_SECRET/,
  );
  assert.throws(
    () =>
      resolveJwtSecret({
        NODE_ENV: "production",
        JWT_SECRET: "development-only-secret",
      }),
    /FATAL: JWT_SECRET/,
  );
  assert.throws(
    () =>
      resolveJwtSecret({
        NODE_ENV: "production",
        JWT_SECRET: "short",
      }),
    /FATAL: JWT_SECRET/,
  );

  const prodSecret = resolveJwtSecret({
    NODE_ENV: "production",
    JWT_SECRET: "a-very-strong-production-secret-key-12345",
  });
  assert.equal(prodSecret, "a-very-strong-production-secret-key-12345");

  const devSecret = resolveJwtSecret({ NODE_ENV: "development" });
  assert.equal(devSecret, "development-only-secret");
});

test("7. CORS origin validator enforces allowlist in production and fails safely when missing", () => {
  const prodMissingValidator = createCorsOriginValidator({
    NODE_ENV: "production",
  });
  prodMissingValidator("https://evil.example.com", (err, allow) => {
    assert.ok(err instanceof Error);
    assert.equal(allow, false);
  });

  const prodValidator = createCorsOriginValidator({
    NODE_ENV: "production",
    CORS_ALLOWED_ORIGINS: "https://app.example.com, https://admin.example.com",
  });

  prodValidator("https://app.example.com", (err, allow) => {
    assert.equal(err, null);
    assert.equal(allow, true);
  });

  prodValidator("https://evil.example.com", (err, allow) => {
    assert.ok(err instanceof Error);
    assert.equal(allow, false);
  });

  // Requests with no Origin header (e.g. mobile apps / curl) are allowed
  prodValidator(undefined, (err, allow) => {
    assert.equal(err, null);
    assert.equal(allow, true);
  });

  // Wildcard '*' is stripped from allowlist
  const parsed = parseAllowedOrigins({
    NODE_ENV: "production",
    CORS_ALLOWED_ORIGINS: "*, https://app.example.com",
  });
  assert.equal(parsed.has("*"), false);
  assert.equal(parsed.has("https://app.example.com"), true);
});

test("1-5. Socket.IO middleware rejects missing, invalid, expired tokens and query.userId impersonation, and accepts valid JWT", async () => {
  const { server, io } = createTestServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Helper to test Engine.IO/Socket.IO handshake via HTTP polling
    const attemptHandshake = async (query: string, headers: Record<string, string> = {}) => {
      const res = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling${query}`, {
        headers,
      });
      const text = await res.text();
      return { status: res.status, text };
    };

    // 1. Missing token
    const noToken = await attemptHandshake("");
    assert.equal(noToken.status, 200);
    // Engine.IO opens, then Socket.IO namespace middleware rejects on connect packet;
    // verify directly against io's middleware stack as well
    const runAuthMiddleware = (handshake: any) =>
      new Promise<{ err?: Error; userId?: string }>((resolve) => {
        const fakeSocket: any = { handshake };
        const fns = (io as any)._nsps.get("/")._fns;
        fns[0](fakeSocket, (err?: Error) => {
          resolve({ err, userId: fakeSocket.userId });
        });
      });

    // 1. No token
    const resNoToken = await runAuthMiddleware({ auth: {}, headers: {}, query: {} });
    assert.ok(resNoToken.err instanceof Error);
    assert.equal(resNoToken.userId, undefined);

    // 2. Invalid JWT
    const resInvalid = await runAuthMiddleware({
      auth: { token: "not.a.valid.jwt" },
      headers: {},
      query: {},
    });
    assert.ok(resInvalid.err instanceof Error);
    assert.equal(resInvalid.userId, undefined);

    // 3. Expired JWT
    const expiredToken = jwt.sign(
      { id: "user-123", role: "user" },
      resolveJwtSecret(),
      { expiresIn: -10 },
    );
    const resExpired = await runAuthMiddleware({
      auth: { token: expiredToken },
      headers: {},
      query: {},
    });
    assert.ok(resExpired.err instanceof Error);
    assert.match(resExpired.err.message, /expired/i);
    assert.equal(resExpired.userId, undefined);

    // 5. Attempted userId impersonation via query.userId (without token)
    const resImpersonateNoToken = await runAuthMiddleware({
      auth: {},
      headers: {},
      query: { userId: "victim-user-999" },
    });
    assert.ok(resImpersonateNoToken.err instanceof Error);
    assert.equal(resImpersonateNoToken.userId, undefined);

    // 5b. Attempted userId impersonation via query.userId WITH valid token for user-123
    const { accessToken } = generateTokens({ id: "user-123", role: "user" });
    const resImpersonateWithToken = await runAuthMiddleware({
      auth: { token: accessToken },
      headers: {},
      query: { userId: "victim-user-999" },
    });
    assert.equal(resImpersonateWithToken.err, undefined);
    assert.equal(resImpersonateWithToken.userId, "user-123");

    // 4. Valid JWT via Authorization header
    const resValidHeader = await runAuthMiddleware({
      auth: {},
      headers: { authorization: `Bearer ${accessToken}` },
      query: {},
    });
    assert.equal(resValidHeader.err, undefined);
    assert.equal(resValidHeader.userId, "user-123");
  } finally {
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("6 & 9. Socket events enforce verified userId (preventing callerId/responderId/senderId spoofing) while preserving legitimate messaging & calling", async () => {
  const { server, io } = createTestServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const emitted: Array<{ room: string; event: string; payload: any }> = [];
    const origTo = io.to.bind(io);
    (io as any).to = (room: string) => {
      const chain = origTo(room);
      return {
        emit: (event: string, payload: any) => {
          emitted.push({ room, event, payload });
          return chain.emit(event, payload);
        },
      };
    };

    const handlers: Record<string, (...args: any[]) => void> = {};
    const fakeSocket: any = {
      id: "sock-1",
      userId: "real-user-1",
      handshake: {},
      join: () => {},
      leave: () => {},
      emit: () => {},
      to: () => ({ emit: () => {} }),
      on: (event: string, cb: (...args: any[]) => void) => {
        handlers[event] = cb;
      },
      disconnect: () => {},
    };

    // Trigger actual registered connection handler(s)
    const connectionListeners = (io as any).listeners("connection");
    assert.ok(connectionListeners.length > 0, "Expected Socket.IO connection listener");
    for (const listener of connectionListeners) {
      listener(fakeSocket);
    }

    // 6a. Spoofed senderId in send_message is overwritten with real-user-1
    await handlers["send_message"]({
      recipientId: "user-2",
      message: { text: "hello", senderId: "spoofed-user" },
    });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].room, "user:user-2");
    assert.equal(emitted[0].event, "new_message");
    assert.equal(emitted[0].payload.senderId, "real-user-1");
    assert.equal(emitted[0].payload.text, "hello");

    // Self-targeting in send_message is ignored
    await handlers["send_message"]({
      recipientId: "real-user-1",
      message: { text: "self" },
    });
    assert.equal(emitted.length, 1);

    // 6b. Spoofed callerId in call_user is overwritten with real-user-1
    await handlers["call_user"]({
      receiverId: "user-2",
      callId: "call-1",
      callType: "video",
      channelName: "chan-1",
      callerId: "spoofed-caller",
    });
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].room, "user:user-2");
    assert.equal(emitted[1].event, "incoming_call");
    assert.equal(emitted[1].payload.callerId, "real-user-1");
    assert.equal(emitted[1].payload.callType, "video");

    // Self-targeting in call_user is ignored
    await handlers["call_user"]({
      receiverId: "real-user-1",
      callId: "call-self",
      callType: "audio",
      channelName: "chan-self",
    });
    assert.equal(emitted.length, 2);

    // 6c. Spoofed responderId in call_response is overwritten with real-user-1
    await handlers["call_response"]({
      callerId: "user-2",
      callId: "call-1",
      action: "accept",
      responderId: "spoofed-responder",
    });
    assert.equal(emitted.length, 3);
    assert.equal(emitted[2].room, "user:user-2");
    assert.equal(emitted[2].event, "call_status");
    assert.equal(emitted[2].payload.responderId, "real-user-1");
    assert.equal(emitted[2].payload.action, "accept");

    // Self-targeting in call_response is ignored
    await handlers["call_response"]({
      callerId: "real-user-1",
      callId: "call-self",
      action: "accept",
    });
    assert.equal(emitted.length, 3);
  } finally {
    io.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
