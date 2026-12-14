import { Server as HttpServer } from "http";
import { Server, Socket } from "socket.io";
import { verifyAccessToken } from "../utils/jwt";
import { createCorsOriginValidator } from "../config/cors";
import { getDefaultRateLimitStore } from "./rate-limit.store";

const SOCKET_RATE_LIMITS = {
  send_message: { windowSeconds: 60, maxRequests: 30 },
  call_user: { windowSeconds: 60, maxRequests: 10 },
  call_response: { windowSeconds: 60, maxRequests: 20 },
} as const;

async function checkSocketRateLimit(
  socket: Socket,
  userId: string,
  event: keyof typeof SOCKET_RATE_LIMITS,
): Promise<boolean> {
  const cfg = SOCKET_RATE_LIMITS[event];
  try {
    const result = await getDefaultRateLimitStore().consume(
      `ws:${event}:u:${userId}`,
      cfg.windowSeconds,
      cfg.maxRequests,
    );
    if (!result.allowed) {
      socket.emit("rate_limit_exceeded", {
        event,
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return false;
    }
    return true;
  } catch {
    socket.emit("rate_limit_exceeded", {
      event,
      retryAfterSeconds: 5,
    });
    return false;
  }
}

export interface AuthenticatedSocket extends Socket {
  userId?: string;
}

export class SocketService {
  private static io: Server | null = null;
  // Track userId -> Set of active socket IDs
  private static userSockets: Map<string, Set<string>> = new Map();

  public static init(server: HttpServer): Server {
    this.io = new Server(server, {
      cors: {
        origin: createCorsOriginValidator(),
        methods: ["GET", "POST"],
        credentials: false,
      },
      transports: ["websocket", "polling"],
      pingTimeout: 30000,
      pingInterval: 10000,
    });

    // Authentication middleware: require a valid JWT on every connection
    this.io.use((socket: AuthenticatedSocket, next) => {
      try {
        const authHeader = socket.handshake.headers?.authorization;
        const headerToken =
          typeof authHeader === "string" && authHeader.startsWith("Bearer ")
            ? authHeader.slice(7).trim()
            : undefined;

        const rawToken =
          socket.handshake.auth?.token ||
          headerToken ||
          (typeof socket.handshake.query?.token === "string"
            ? socket.handshake.query.token
            : undefined);

        if (!rawToken || typeof rawToken !== "string" || !rawToken.trim()) {
          return next(new Error("Authentication error: valid JWT token required"));
        }

        const decoded = verifyAccessToken(rawToken.trim());
        const verifiedUserId = decoded?.id || (decoded?.userId as string | undefined);
        if (!verifiedUserId || typeof verifiedUserId !== "string") {
          return next(new Error("Authentication error: invalid token payload"));
        }

        socket.userId = verifiedUserId;
        return next();
      } catch (err: any) {
        return next(new Error("Authentication error: " + (err?.message || "invalid token")));
      }
    });

    this.io.on("connection", (socket: AuthenticatedSocket) => {
      const userId = socket.userId;
      if (!userId) {
        socket.disconnect(true);
        return;
      }

      // Register socket in user pool
      if (!this.userSockets.has(userId)) {
        this.userSockets.set(userId, new Set());
      }
      this.userSockets.get(userId)!.add(socket.id);

      // Join personal user room (e.g., user:usr_123)
      socket.join(`user:${userId}`);
      console.log(`[WebSocket] User connected: ${userId} (socket ${socket.id})`);

      // Notify caller of connection status
      socket.emit("connected", { status: "ok", userId });

      // 1. Join a specific conversation room
      socket.on("join_conversation", (conversationId: string) => {
        if (conversationId) {
          socket.join(`conv:${conversationId}`);
        }
      });

      // 2. Leave a conversation room
      socket.on("leave_conversation", (conversationId: string) => {
        if (conversationId) {
          socket.leave(`conv:${conversationId}`);
        }
      });

      // 3. Realtime Chat Message (instant sub-50ms peer delivery)
      socket.on(
        "send_message",
        async (payload: {
          recipientId: string;
          message: any;
          conversationId?: string;
        }) => {
          const { recipientId, message, conversationId } = payload || {};
          if (!recipientId || typeof recipientId !== "string" || !message) return;
          if (recipientId === userId) return;
          if (!(await checkSocketRateLimit(socket, userId, "send_message"))) return;

          const sanitizedMessage =
            typeof message === "object" && message !== null
              ? { ...message, senderId: userId }
              : message;

          // Dispatch to recipient's personal inbox room
          this.io?.to(`user:${recipientId}`).emit("new_message", sanitizedMessage);

          // If conversationId provided, also emit to that room
          if (conversationId) {
            socket.to(`conv:${conversationId}`).emit("new_message", sanitizedMessage);
          }
        }
      );

      // 4. Typing indicators ("Sarah is typing...")
      socket.on(
        "typing_start",
        (data: { recipientId: string; conversationId?: string }) => {
          if (data?.recipientId) {
            this.io?.to(`user:${data.recipientId}`).emit("user_typing", {
              userId,
              conversationId: data.conversationId,
              isTyping: true,
            });
          }
        }
      );

      socket.on(
        "typing_stop",
        (data: { recipientId: string; conversationId?: string }) => {
          if (data?.recipientId) {
            this.io?.to(`user:${data.recipientId}`).emit("user_typing", {
              userId,
              conversationId: data.conversationId,
              isTyping: false,
            });
          }
        }
      );

      // 5. Incoming Call Signaling (Replaces Agora RTM signaling)
      socket.on(
        "call_user",
        async (callData: {
          receiverId: string;
          callId: string;
          callType: "audio" | "video";
          channelName: string;
          callerName?: string;
          callerAvatar?: string;
        }) => {
          const { receiverId } = callData || {};
          if (!receiverId || typeof receiverId !== "string" || receiverId === userId) return;
          if (!(await checkSocketRateLimit(socket, userId, "call_user"))) return;

          console.log(`[WebSocket] Call signal from ${userId} to ${receiverId}`);
          this.io?.to(`user:${receiverId}`).emit("incoming_call", {
            ...callData,
            callerId: userId,
            event: "INCOMING_CALL",
          });
        }
      );

      // 6. Call Status Signaling (accept, reject, busy, end)
      socket.on(
        "call_response",
        async (data: {
          callerId: string;
          callId: string;
          action: "accept" | "reject" | "busy" | "end";
        }) => {
          const { callerId, action, callId } = data || {};
          if (!callerId || typeof callerId !== "string" || callerId === userId) return;
          if (!(await checkSocketRateLimit(socket, userId, "call_response"))) return;

          this.io?.to(`user:${callerId}`).emit("call_status", {
            callId,
            action,
            responderId: userId,
          });
        }
      );

      // Disconnect
      socket.on("disconnect", () => {
        const sockets = this.userSockets.get(userId);
        if (sockets) {
          sockets.delete(socket.id);
          if (sockets.size === 0) {
            this.userSockets.delete(userId);
          }
        }
        console.log(`[WebSocket] User disconnected: ${userId} (${socket.id})`);
      });
    });

    return this.io;
  }

  /**
   * Emit an event directly to a user from backend REST controllers or services
   */
  public static emitToUser(userId: string, event: string, data: any): void {
    if (this.io) {
      this.io.to(`user:${userId}`).emit(event, data);
    }
  }

  /**
   * Immediately disconnect all active sockets belonging to a user (logout / deactivate / delete)
   */
  public static disconnectUser(userId: string): void {
    const socketIds = this.userSockets.get(userId);
    if (!socketIds || !this.io) return;

    for (const socketId of Array.from(socketIds)) {
      const sock = this.io.sockets.sockets.get(socketId);
      if (sock) {
        sock.disconnect(true);
      }
    }
    this.userSockets.delete(userId);
  }

  public static getIO(): Server | null {
    return this.io;
  }
}

export default SocketService;

