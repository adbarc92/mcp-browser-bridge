import { WebSocketServer, WebSocket } from "ws";
import {
  ErrorCodes,
  EXTENSION_ORIGIN,
  KEEPALIVE_INTERVAL_MS,
  MAX_FRAME_BYTES,
  MAX_JSON_DEPTH,
  WS_PORT,
  type JsonRpcEvent,
  type JsonRpcError,
} from "./protocol.js";
import { PendingRequests } from "./utils/pending-requests.js";
import { logger } from "./utils/logger.js";
import { exceedsByteLength, exceedsDepth, isAllowedHost, isAllowedOrigin } from "./validation.js";

type EventHandler = (event: JsonRpcEvent) => void;

const LOG_PREVIEW_CHARS = 200;

// Frames can be many megabytes (screenshots); never dump a whole one into the log.
function preview(raw: string): string {
  return raw.length > LOG_PREVIEW_CHARS
    ? `${raw.slice(0, LOG_PREVIEW_CHARS)}... (${raw.length} chars)`
    : raw;
}

// Callers rely on rejections having a `message`, so wrap anything that isn't a proper error.
// Must never throw: it runs in the socket message callback, where a throw kills the process.
function toJsonRpcError(error: unknown): JsonRpcError {
  if (
    typeof error === "object" && error !== null &&
    typeof (error as JsonRpcError).message === "string"
  ) {
    return error as JsonRpcError;
  }
  let message: string;
  try {
    message = typeof error === "string" && error
      ? error
      : `Malformed response from extension (error: ${JSON.stringify(error)})`;
  } catch {
    // JSON.parse accepts nesting deep enough to overflow the stack in JSON.stringify
    message = "Unknown extension error";
  }
  return { code: ErrorCodes.INTERNAL_ERROR, message };
}

export class BridgeWebSocketServer {
  private wss: WebSocketServer | null = null;
  private client: WebSocket | null = null;
  private pendingRequests = new PendingRequests();
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private eventHandlers = new Map<string, EventHandler[]>();
  private lastRejectedOrigin: string | null = null;
  private lastRejectedExtensionOrigin: string | null = null;

  get isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  // When some other extension (typically a copy from before 1.2.3, whose ID was derived from
  // its folder path) was refused, explain why so the "not connected" error is actionable.
  get refusedExtensionHint(): string | null {
    if (!this.lastRejectedExtensionOrigin) return null;
    return (
      `An extension (${this.lastRejectedExtensionOrigin}) tried to connect and was refused: ` +
      `since 1.2.3 the server only accepts ${EXTENSION_ORIGIN}. If that is an older copy of ` +
      `Browser Bridge MCP, update it, remove it in chrome://extensions, and Load unpacked the ` +
      `extension/ folder again.`
    );
  }

  start(): void {
    if (this.wss) {
      // Overwriting the reference would leave the first server holding the port, unstoppable.
      logger.warn("WebSocket server already started");
      return;
    }

    let listening = false;
    const wss = new WebSocketServer({
      host: "127.0.0.1",
      port: WS_PORT,
      maxPayload: MAX_FRAME_BYTES,
      verifyClient: (
        info: { origin: string | undefined; req: import("http").IncomingMessage },
        callback: (result: boolean, code?: number, message?: string) => void,
      ) => {
        const host = info.req.headers.host;
        if (!isAllowedHost(host, WS_PORT)) {
          logger.warn(`Rejected connection with Host: ${JSON.stringify(host ?? null)}`);
          callback(false, 403, "Forbidden");
          return;
        }
        // Only this project's extension may connect: exact match on its pinned origin.
        // Other extensions, web pages, and clients sending no Origin header are refused.
        const origin = info.origin ?? null;
        if (!isAllowedOrigin(origin, [EXTENSION_ORIGIN])) {
          // A refused extension retries every <=30s forever; warn once per origin, not per retry.
          const message = `Rejected connection from origin: ${JSON.stringify(origin)}`;
          if (origin === this.lastRejectedOrigin) logger.debug(message);
          else logger.warn(message);
          this.lastRejectedOrigin = origin;
          if (origin?.startsWith("chrome-extension://")) {
            this.lastRejectedExtensionOrigin = origin;
          }
          callback(false, 403, "Forbidden");
          return;
        }
        logger.info(`Accepted connection from origin: ${origin}`);
        callback(true);
      },
    });

    this.wss = wss;

    wss.on("listening", () => {
      listening = true;
      logger.info(`WebSocket server listening on 127.0.0.1:${WS_PORT}`);
    });

    wss.on("connection", (ws, req) => {
      const origin = req.headers.origin || "unknown";
      logger.info(`Extension connected from ${origin}`);

      // Single client: reassign first so the old connection's close handler is a no-op
      const oldClient = this.client;
      this.client = ws;
      if (oldClient) {
        if (oldClient.readyState === WebSocket.OPEN) {
          logger.info("Replacing existing client connection");
          oldClient.close(1000, "Replaced by new connection");
        }
        // That no-op also skips its rejectAll, so fail the old connection's requests here
        // instead of leaving them to hang until they time out.
        this.pendingRequests.rejectAll({
          code: ErrorCodes.NOT_CONNECTED,
          message: "Extension disconnected (replaced by a new connection)",
        });
      }
      this.startKeepalive();

      ws.on("message", (data) => {
        // A replaced socket can still deliver frames until its close handshake finishes
        if (this.client !== ws) return;
        this.handleMessage(data.toString());
      });

      ws.on("close", (code, reason) => {
        logger.info(`Extension disconnected: ${code} ${reason.toString()}`);
        if (this.client === ws) {
          this.client = null;
          this.stopKeepalive();
          this.pendingRequests.rejectAll({
            code: ErrorCodes.NOT_CONNECTED,
            message: "Extension disconnected",
          });
        }
      });

      ws.on("error", (err) => {
        logger.error("WebSocket client error", err.message);
      });
    });

    wss.on("error", (err) => {
      logger.error("WebSocket server error", err.message);
      // Never bound (e.g. port in use): drop it so start() can be retried
      if (!listening && this.wss === wss) this.wss = null;
    });
  }

  stop(): void {
    this.stopKeepalive();
    if (this.client) {
      this.client.close(1000, "Server shutting down");
      this.client = null;
    }
    this.pendingRequests.rejectAll({
      code: ErrorCodes.INTERNAL_ERROR,
      message: "Server shutting down",
    });
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }
  }

  async send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    if (!this.isConnected) {
      const base = "No Chrome extension connected. Please open the extension and check the connection.";
      const hint = this.refusedExtensionHint;
      throw {
        code: ErrorCodes.NOT_CONNECTED,
        message: hint ? `${base} ${hint}` : base,
      } satisfies JsonRpcError;
    }

    const { request, promise } = this.pendingRequests.create(method, params, timeoutMs);
    logger.debug(`Sending request: ${method}`, request);
    // If sending fails, settle the request now. Throwing past it would orphan `promise`, whose
    // later timeout would be an unhandled rejection that kills the process.
    try {
      const frame = JSON.stringify(request);
      if (exceedsByteLength(frame, MAX_FRAME_BYTES)) {
        this.pendingRequests.reject(request.id, {
          code: ErrorCodes.INVALID_PARAMS,
          message: `Request is larger than the ${MAX_FRAME_BYTES}-byte limit`,
        });
        return promise;
      }
      this.client!.send(frame, (err) => {
        if (!err) return;
        this.pendingRequests.reject(request.id, {
          code: ErrorCodes.NOT_CONNECTED,
          message: `Failed to send request to extension: ${err.message}`,
        });
      });
    } catch (err) {
      this.pendingRequests.reject(request.id, {
        code: ErrorCodes.INTERNAL_ERROR,
        message: `Failed to send request: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return promise;
  }

  on(event: string, handler: EventHandler): void {
    const handlers = this.eventHandlers.get(event) || [];
    handlers.push(handler);
    this.eventHandlers.set(event, handlers);
  }

  private handleMessage(raw: string): void {
    // Handle keepalive
    if (raw === "pong") {
      logger.debug("Received pong");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      logger.warn("Failed to parse message", preview(raw));
      return;
    }

    // Valid JSON need not be an object, and `"id" in null` would throw out of the socket callback
    if (typeof parsed !== "object" || parsed === null) {
      logger.warn("Unhandled message", preview(raw));
      return;
    }
    const message = parsed as { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
    const hasId = message.id !== undefined && message.id !== null;

    // Consumers walk this data recursively. As with other malformed frames, one that names a
    // pending request fails that request rather than letting it time out.
    if (exceedsDepth(parsed, MAX_JSON_DEPTH)) {
      logger.warn("Dropped message nested too deeply", preview(raw));
      if (hasId) {
        this.pendingRequests.reject(message.id as string, {
          code: ErrorCodes.INTERNAL_ERROR,
          message: `Malformed response from extension (nested deeper than ${MAX_JSON_DEPTH} levels)`,
        });
      }
      return;
    }

    // Response to a pending request. One carrying neither result nor error is malformed, but
    // still names its request, so fail that request rather than letting it time out.
    if (hasId && ("result" in message || "error" in message || !("method" in message))) {
      const id = message.id as string; // any other type matches no pending request
      const settled = message.error || !("result" in message)
        ? this.pendingRequests.reject(id, toJsonRpcError(message.error))
        : this.pendingRequests.resolve(id, message.result);
      if (!settled) logger.debug("Ignoring response with unknown or already settled id", message.id);
      return;
    }

    // Unsolicited event from extension
    if ("method" in message && !hasId) {
      const event = parsed as JsonRpcEvent;
      logger.debug(`Received event: ${event.method}`);
      const handlers = this.eventHandlers.get(event.method) || [];
      for (const handler of handlers) {
        try {
          handler(event);
        } catch (err) {
          logger.error(`Event handler error for ${event.method}`, err);
        }
      }
      return;
    }

    logger.warn("Unhandled message", preview(raw));
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      if (this.isConnected) {
        this.client!.send("ping");
        logger.debug("Sent ping");
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }
}
