import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { WebSocket } from "ws";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Mock protocol to use a test port — factory cannot reference outer variables
vi.mock("./protocol.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./protocol.js")>();
  return { ...mod, WS_PORT: 17483 };
});

const { BridgeWebSocketServer } = await import("./ws-server.js");
const { ErrorCodes } = await import("./protocol.js");
const { createMcpServer } = await import("./mcp-server.js");

const TEST_PORT = 17483;

// Derive the extension ID the way Chromium does: SHA-256 of the manifest `key`
// (DER-encoded public key), first 32 hex digits, each mapped 0-f -> a-p.
// Computed independently of the server so a key/ID mismatch fails the suite.
function extensionIdFromManifest(): string {
  const manifestUrl = new URL("../extension/manifest.json", import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
  if (typeof manifest.key !== "string") {
    throw new Error("extension/manifest.json has no `key`; the extension ID would not be stable");
  }
  const hex = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex");
  return [...hex.slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join("");
}

const REAL_EXTENSION_ORIGIN = `chrome-extension://${extensionIdFromManifest()}`;

// Every client opened by a test, so teardown closes them even when an assertion fails.
const openClients: WebSocket[] = [];

function connectClient(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${TEST_PORT}`, {
      origin: REAL_EXTENSION_ORIGIN,
    });
    openClients.push(client);
    client.on("open", () => resolve(client));
    client.on("error", reject);
  });
}

// Attempt a handshake and report whether it opened or was refused (with HTTP status).
// Passing `undefined` sends no Origin header at all.
function tryConnect(origin: string | undefined): Promise<{ opened: boolean; status?: number }> {
  return new Promise((resolve) => {
    const client = new WebSocket(
      `ws://127.0.0.1:${TEST_PORT}`,
      origin === undefined ? {} : { origin },
    );
    client.on("open", () => {
      client.close();
      resolve({ opened: true });
    });
    client.on("unexpected-response", (_req, res) => {
      resolve({ opened: false, status: res.statusCode });
      res.resume();
      client.terminate();
    });
    client.on("error", () => resolve({ opened: false }));
  });
}

function waitForMessage(client: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    client.once("message", (data) => resolve(data.toString()));
  });
}

// Act as the extension: call `respond` with each request, skipping keepalive pings.
function onRequest(client: WebSocket, respond: (request: any) => void): void {
  client.on("message", (data) => {
    const raw = data.toString();
    if (raw !== "ping") respond(JSON.parse(raw));
  });
}

function nextRequest(client: WebSocket): Promise<any> {
  return new Promise((resolve) => onRequest(client, resolve));
}

function reply(client: WebSocket, body: Record<string, unknown>): void {
  client.send(JSON.stringify({ jsonrpc: "2.0", ...body }));
}

function waitForClose(client: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    client.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

describe("BridgeWebSocketServer", () => {
  let server: InstanceType<typeof BridgeWebSocketServer>;

  const pendingCount = () => (server as any).pendingRequests.size;

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server = new BridgeWebSocketServer();
    server.start();
    await new Promise((r) => setTimeout(r, 50));
  });

  afterEach(async () => {
    server.stop();
    for (const client of openClients.splice(0)) client.terminate();
    vi.useRealTimers();
    await new Promise((r) => setTimeout(r, 50));
  });

  describe("origin check", () => {
    it("server's allowed extension ID matches the ID derived from the manifest key", async () => {
      const { EXTENSION_ORIGIN } = await import("./protocol.js");
      expect(EXTENSION_ORIGIN).toBe(REAL_EXTENSION_ORIGIN);
    });

    it("accepts this project's extension", async () => {
      const result = await tryConnect(REAL_EXTENSION_ORIGIN);
      expect(result.opened).toBe(true);
    });

    it("rejects a different extension's origin", async () => {
      const result = await tryConnect("chrome-extension://abcdefghijklmnopabcdefghijklmnop");
      expect(result).toEqual({ opened: false, status: 403 });
      expect(server.isConnected).toBe(false);
    });

    it("rejects a lookalike origin that only prefixes the real one", async () => {
      const result = await tryConnect(`${REAL_EXTENSION_ORIGIN}x`);
      expect(result).toEqual({ opened: false, status: 403 });
      expect(server.isConnected).toBe(false);
    });

    it("rejects connections with no Origin header", async () => {
      const result = await tryConnect(undefined);
      expect(result).toEqual({ opened: false, status: 403 });
      expect(server.isConnected).toBe(false);
    });

    it("rejects a web page origin", async () => {
      const result = await tryConnect("https://example.com");
      expect(result).toEqual({ opened: false, status: 403 });
      expect(server.isConnected).toBe(false);
    });

    it("explains a refused extension in the not-connected error (e.g. a pre-1.2.3 copy)", async () => {
      const oldOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
      await tryConnect(oldOrigin);
      expect(server.refusedExtensionHint).toContain(oldOrigin);
      expect(server.refusedExtensionHint).toContain(REAL_EXTENSION_ORIGIN.replace("chrome-extension://", ""));

      const err: any = await server.send("browser.navigate", { url: "https://example.com" }).catch((e) => e);
      expect(err.code).toBe(ErrorCodes.NOT_CONNECTED);
      expect(err.message).toContain(oldOrigin);
      expect(err.message).toContain("Load unpacked");
    });

    it("gives no extension hint when only non-extension origins were refused", async () => {
      await tryConnect("https://example.com");
      await tryConnect(undefined);
      expect(server.refusedExtensionHint).toBeNull();
    });

    it("does not let a rejected connection displace the connected extension", async () => {
      const client = await connectClient();
      const result = await tryConnect("chrome-extension://abcdefghijklmnopabcdefghijklmnop");
      expect(result.opened).toBe(false);
      expect(client.readyState).toBe(WebSocket.OPEN);
      expect(server.isConnected).toBe(true);
      client.close();
    });
  });

  describe("connection", () => {
    it("accepts connections from the extension", async () => {
      const client = await connectClient();
      expect(server.isConnected).toBe(true);
      client.close();
    });

    it("reports disconnected before any client connects", () => {
      expect(server.isConnected).toBe(false);
    });

    it("reports disconnected after client closes", async () => {
      const client = await connectClient();
      expect(server.isConnected).toBe(true);

      client.close();
      await new Promise<void>((resolve) => client.on("close", resolve));

      expect(server.isConnected).toBe(false);
    });

    it("replaces existing client when a new one connects", async () => {
      const client1 = await connectClient();
      expect(server.isConnected).toBe(true);

      const closePromise = new Promise<void>((resolve) => client1.on("close", resolve));
      const client2 = await connectClient();
      expect(server.isConnected).toBe(true);

      await closePromise;
      expect(client1.readyState).toBe(WebSocket.CLOSED);

      client2.close();
    });
  });

  describe("send", () => {
    it("throws NOT_CONNECTED when no client is connected", async () => {
      try {
        await server.send("browser.navigate", { url: "https://example.com" });
        expect.fail("should have thrown");
      } catch (err: any) {
        expect(err.code).toBe(ErrorCodes.NOT_CONNECTED);
      }
    });

    it("sends a JSON-RPC request and resolves with the response", async () => {
      const client = await connectClient();

      client.on("message", (data) => {
        const raw = data.toString();
        if (raw === "ping") return;
        const msg = JSON.parse(raw);
        client.send(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { ok: true },
        }));
      });

      const result = await server.send("browser.navigate", { url: "https://example.com" });
      expect(result).toEqual({ ok: true });

      client.close();
    });

    it("rejects when the response contains an error", async () => {
      const client = await connectClient();

      client.on("message", (data) => {
        const raw = data.toString();
        if (raw === "ping") return;
        const msg = JSON.parse(raw);
        client.send(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: ErrorCodes.ELEMENT_NOT_FOUND, message: "Selector not found" },
        }));
      });

      try {
        await server.send("browser.click", { selector: "#missing" });
        expect.fail("should have thrown");
      } catch (err: any) {
        expect(err.code).toBe(ErrorCodes.ELEMENT_NOT_FOUND);
        expect(err.message).toBe("Selector not found");
      }

      client.close();
    });
  });

  describe("events", () => {
    it("dispatches events to registered handlers", async () => {
      const client = await connectClient();
      const received: any[] = [];

      server.on("event.console", (event: any) => {
        received.push(event);
      });

      client.send(JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        method: "event.console",
        params: { tabId: 1, level: "error", message: "Uncaught TypeError" },
      }));

      await new Promise((r) => setTimeout(r, 50));

      expect(received).toHaveLength(1);
      expect(received[0].method).toBe("event.console");
      expect(received[0].params.level).toBe("error");

      client.close();
    });
  });

  describe("keepalive", () => {
    it("sends ping messages to the connected client", async () => {
      const client = await connectClient();
      const msgPromise = waitForMessage(client);

      vi.advanceTimersByTime(20_000);

      const msg = await msgPromise;
      expect(msg).toBe("ping");

      client.close();
    });
  });

  describe("stop", () => {
    it("rejects all pending requests on shutdown", async () => {
      const client = await connectClient();

      const sendPromise = server.send("browser.navigate", { url: "https://example.com" }).catch((e: any) => e);

      await new Promise((r) => setTimeout(r, 50));

      server.stop();

      const err = await sendPromise;
      expect(err.code).toBe(ErrorCodes.INTERNAL_ERROR);
      expect(err.message).toContain("shutting down");
    });
  });

  // Start a request and wait until the extension has received it. The outcome is captured
  // rather than thrown, so a rejection is never momentarily unhandled.
  async function startRequest(client: WebSocket) {
    const received = nextRequest(client);
    const outcome: Promise<{ result?: any; error?: any }> = server
      .send("browser.navigate", { url: "https://example.com" })
      .then((result) => ({ result }), (error) => ({ error }));
    const { id } = await received;
    return { id: id as string, outcome };
  }

  async function expectRoundTrip(client: WebSocket): Promise<void> {
    const { id, outcome } = await startRequest(client);
    reply(client, { id, result: { ok: true } });
    expect(await outcome).toEqual({ result: { ok: true } });
    expect(pendingCount()).toBe(0);
  }

  describe("client replacement", () => {
    it("rejects the in-flight request when its client is replaced", async () => {
      const client1 = await connectClient();
      const { outcome } = await startRequest(client1);
      expect(pendingCount()).toBe(1);

      const closed = waitForClose(client1);
      const client2 = await connectClient();

      const { error } = await outcome;
      expect(error.code).toBe(ErrorCodes.NOT_CONNECTED);
      expect(error.message).toContain("replaced by a new connection");
      expect(pendingCount()).toBe(0);
      expect(await closed).toEqual({ code: 1000, reason: "Replaced by new connection" });

      // The old socket's close handler must not tear down the new connection
      expect(server.isConnected).toBe(true);
      await expectRoundTrip(client2);
    });

    it("ignores late response frames from a replaced socket", async () => {
      const client1 = await connectClient();
      const staleSocket: WebSocket = (server as any).client;
      const old = await startRequest(client1);

      // Paused, client1 never sees the server's close frame, so it stays able to send
      client1.pause();
      const client2 = await connectClient();
      expect((await old.outcome).error.code).toBe(ErrorCodes.NOT_CONNECTED);
      const active = await startRequest(client2);

      const lateFrames = [
        { id: old.id, result: { from: "stale" } },
        { id: active.id, error: { code: ErrorCodes.EXECUTION_ERROR, message: "stale" } },
        { id: active.id, result: { from: "stale" } },
      ];
      for (const frame of lateFrames) {
        // Registered after the server's own listener, so it fires once the server is done
        const delivered = waitForMessage(staleSocket);
        reply(client1, frame);
        await delivered;
        expect(pendingCount()).toBe(1);
      }

      reply(client2, { id: active.id, result: { from: "active" } });
      expect(await active.outcome).toEqual({ result: { from: "active" } });
      expect(pendingCount()).toBe(0);
    });
  });

  describe("send failure", () => {
    it("rejects immediately when the socket write fails", async () => {
      await connectClient();
      // Destroyed underneath ws: it still reports OPEN, but the write fails
      (server as any).client._socket.destroy();
      expect(server.isConnected).toBe(true);

      const err: any = await server.send("browser.getTabs").catch((e) => e);
      expect(err.code).toBe(ErrorCodes.NOT_CONNECTED);
      expect(err.message).toContain("Failed to send request to extension");
      expect(pendingCount()).toBe(0);

      await expectRoundTrip(await connectClient());
    });

    it("rejects immediately when the request cannot be serialized", async () => {
      const client = await connectClient();

      const err: any = await server.send("browser.fill", { value: BigInt(1) }).catch((e) => e);
      expect(err.code).toBe(ErrorCodes.INTERNAL_ERROR);
      expect(err.message).toContain("Failed to send request");
      expect(pendingCount()).toBe(0);

      await expectRoundTrip(client);
    });
  });

  describe("malformed response frames", () => {
    // Deep enough to overflow a recursive JSON.stringify. Built by hand for the same reason.
    const NESTING = 100_000;
    const deepErrorFrame = (id: string) =>
      `{"jsonrpc":"2.0","id":${JSON.stringify(id)},` +
      `"error":{"data":${"[".repeat(NESTING)}${"]".repeat(NESTING)}}}`;

    it.each([
      ["invalid JSON", "{not json"],
      ["an empty frame", ""],
      ["JSON null", "null"],
      ["a JSON primitive", "42"],
      ["a result with no id", '{"jsonrpc":"2.0","result":{"ok":false}}'],
      ["a result with a null id", '{"jsonrpc":"2.0","id":null,"result":{"ok":false}}'],
      ["an error with no id", '{"jsonrpc":"2.0","error":{"code":-32603,"message":"x"}}'],
      ["a result with an unknown id", '{"jsonrpc":"2.0","id":"unknown","result":{"ok":false}}'],
      ["a deeply nested error with an unknown id", deepErrorFrame("unknown")],
    ])("ignores %s without disturbing the pending request", async (_name, frame) => {
      const client = await connectClient();
      const { id, outcome } = await startRequest(client);

      // Frames arrive in order, so the valid reply is only handled after the malformed one
      client.send(frame);
      reply(client, { id, result: { ok: true } });

      expect(await outcome).toEqual({ result: { ok: true } });
      expect(pendingCount()).toBe(0);
      expect(server.isConnected).toBe(true);
    });

    it.each([
      ["a null error", { error: null }, "(error: null)"],
      ["a numeric error", { error: 7 }, "(error: 7)"],
      ["a string error", { error: "boom" }, "boom"],
      ["an error without a message", { error: { code: 1 } }, '(error: {"code":1})'],
      ["an error with a non-string message", { error: { message: 42 } }, '(error: {"message":42})'],
      ["neither result nor error", {}, "Malformed response from extension"],
    ])("rejects the pending request on %s", async (_name, body, expected) => {
      const client = await connectClient();
      const { id, outcome } = await startRequest(client);

      reply(client, { id, ...body });

      const { error } = await outcome;
      expect(error.code).toBe(ErrorCodes.INTERNAL_ERROR);
      expect(error.message).toContain(expected);
      expect(pendingCount()).toBe(0);
      await expectRoundTrip(client);
    });

    it("rejects the pending request on a deeply nested error and keeps serving", async () => {
      const client = await connectClient();
      const { id, outcome } = await startRequest(client);

      client.send(deepErrorFrame(id));

      // The text is not asserted: newer V8 versions can stringify this without overflowing.
      // The next test pins the fallback on every version.
      const { error } = await outcome;
      expect(error.code).toBe(ErrorCodes.INTERNAL_ERROR);
      expect(typeof error.message).toBe("string");
      expect(pendingCount()).toBe(0);
      await expectRoundTrip(client);
    });

    it("falls back to a fixed message when the error cannot be stringified", async () => {
      const client = await connectClient();
      const { id, outcome } = await startRequest(client);

      const realStringify = JSON.stringify as (...args: any[]) => string;
      const spy = vi.spyOn(JSON, "stringify").mockImplementation(((...args: any[]) => {
        if (args[0]?.unserializable) throw new RangeError("Maximum call stack size exceeded");
        return realStringify(...args);
      }) as typeof JSON.stringify);
      try {
        reply(client, { id, error: { unserializable: true } });
        const { error } = await outcome;
        expect(error).toEqual({
          code: ErrorCodes.INTERNAL_ERROR,
          message: "Unknown extension error",
        });
      } finally {
        spy.mockRestore();
      }
      expect(pendingCount()).toBe(0);
      await expectRoundTrip(client);
    });
  });
});
