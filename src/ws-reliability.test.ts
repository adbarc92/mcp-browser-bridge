import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { connect as connectTcp } from "node:net";
import { createContext, runInContext, type Context } from "node:vm";
import { WebSocket } from "ws";

// The reconnect loops would log hundreds of lines. Read when the logger loads, hence hoisted.
vi.hoisted(() => vi.stubEnv("BRIDGE_LOG_LEVEL", "error"));

// Its own port, since test files run in parallel, and a small frame limit so that the size
// tests need not build 100 MB strings. The factory cannot reference outer variables.
vi.mock("./protocol.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./protocol.js")>();
  return { ...mod, WS_PORT: 17484, MAX_FRAME_BYTES: 64 * 1024 };
});

const { BridgeWebSocketServer } = await import("./ws-server.js");
const { ErrorCodes, EXTENSION_ORIGIN, MAX_FRAME_BYTES, MAX_JSON_DEPTH } = await import("./protocol.js");

const PORT = 17484;

type Outcome = { result?: any; error?: any };

describe("WebSocket server reliability", () => {
  let server: InstanceType<typeof BridgeWebSocketServer>;
  const openClients: WebSocket[] = [];

  const pendingCount = () => (server as any).pendingRequests.size;
  const socketCount = () => (server as any).wss.clients.size;

  beforeEach(async () => {
    // Faked so that vi.getTimerCount() sees every timer the server and `ws` leave behind.
    // Socket I/O stays real.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    server = new BridgeWebSocketServer();
    server.start();
    await once((server as any).wss, "listening");
  });

  afterEach(async () => {
    const wss = (server as any).wss;
    for (const client of openClients.splice(0)) client.terminate();
    server.stop();
    if (wss) await once(wss, "close");
    vi.useRealTimers();
  });

  function open(headers: Record<string, string> = {}): WebSocket {
    const client = new WebSocket(`ws://127.0.0.1:${PORT}`, {
      headers: { Origin: EXTENSION_ORIGIN, ...headers },
    });
    client.on("error", () => {}); // refusals and resets are asserted on through other events
    openClients.push(client);
    return client;
  }

  async function connectClient(): Promise<WebSocket> {
    const client = open();
    await once(client, "open");
    return client;
  }

  // The HTTP status of the handshake: 101 when accepted
  function handshake(headers: Record<string, string>): Promise<number | undefined> {
    return new Promise((resolve) => {
      const client = open(headers);
      client.once("open", () => resolve(101));
      client.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
  }

  // Captures the outcome, so that a rejection is never momentarily unhandled
  function request(params?: Record<string, unknown>): Promise<Outcome> {
    return server.send("browser.evaluate", params).then((result) => ({ result }), (error) => ({ error }));
  }

  async function startRequest(client: WebSocket) {
    const received = once(client, "message");
    const outcome = request();
    const { id } = JSON.parse((await received)[0].toString());
    return { id: id as string, outcome };
  }

  async function expectRoundTrip(client: WebSocket): Promise<void> {
    const { id, outcome } = await startRequest(client);
    client.send(JSON.stringify({ jsonrpc: "2.0", id, result: "ok" }));
    expect(await outcome).toEqual({ result: "ok" });
    expect(pendingCount()).toBe(0);
  }

  describe("handshake Host and Origin", () => {
    it.each([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`])("accepts Host %s", async (Host) => {
      expect(await handshake({ Host })).toBe(101);
    });

    it.each([
      ["a rebound DNS name", `evil.example:${PORT}`],
      ["a loopback prefix on another domain", `127.0.0.1.evil.example:${PORT}`],
      ["another port", "127.0.0.1:7483"],
      ["no port", "127.0.0.1"],
      ["credentials", `x@127.0.0.1:${PORT}`],
    ])("refuses the real extension origin when Host is %s", async (_name, Host) => {
      expect(await handshake({ Host })).toBe(403);
      expect(server.isConnected).toBe(false);
    });

    it.each([
      ["the opaque origin", "null"],
      ["a loopback page", `http://127.0.0.1:${PORT}`],
      ["a trailing slash", `${EXTENSION_ORIGIN}/`],
      ["different case", EXTENSION_ORIGIN.toUpperCase()],
    ])("refuses a loopback Host when Origin is %s", async (_name, Origin) => {
      expect(await handshake({ Origin })).toBe(403);
      expect(server.isConnected).toBe(false);
    });

    it.each([
      ["no", ""],
      ["an empty", "Host:\r\n"],
    ])("refuses a handshake with %s Host header", async (_name, hostLine) => {
      // Node's client fills in Host itself, so this has to be written by hand. The status
      // depends on whether Node's HTTP server or the bridge's own check refuses it first.
      const socket = connectTcp(PORT, "127.0.0.1");
      socket.write(
        `GET / HTTP/1.1\r\n${hostLine}Connection: Upgrade\r\nUpgrade: websocket\r\n` +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          `Origin: ${EXTENSION_ORIGIN}\r\n\r\n`,
      );
      const [data] = await once(socket, "data");
      socket.destroy();
      expect(data.toString()).toMatch(/^HTTP\/1\.1 40[03] /);
      expect(server.isConnected).toBe(false);
    });

    it("keeps the connected extension through a burst of refused handshakes", async () => {
      const client = await connectClient();
      const attempts = Array.from({ length: 20 }, (_, i) =>
        handshake(i % 2 ? { Host: `evil.example:${PORT}` } : { Origin: "https://evil.example" }),
      );
      expect(new Set(await Promise.all(attempts))).toEqual(new Set([403]));
      expect(socketCount()).toBe(1);
      await expectRoundTrip(client);
    });
  });

  describe("frame limits", () => {
    // Nesting is counted from the frame's outermost object, which is level 1
    const nestedReply = (id: string, depth: number) =>
      `{"jsonrpc":"2.0","id":"${id}","result":${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}}`;

    it("accepts a response nested to exactly the limit", async () => {
      const client = await connectClient();
      const { id, outcome } = await startRequest(client);
      client.send(nestedReply(id, MAX_JSON_DEPTH));
      expect((await outcome).result).toBeInstanceOf(Array);
    });

    it("fails the request, not the connection, one level past the limit", async () => {
      const client = await connectClient();
      const { id, outcome } = await startRequest(client);
      client.send(nestedReply(id, MAX_JSON_DEPTH + 1));

      const { error } = await outcome;
      expect(error.code).toBe(ErrorCodes.INTERNAL_ERROR);
      expect(error.message).toContain("nested deeper");
      await expectRoundTrip(client);
    });

    it("does not dispatch an event nested too deeply", async () => {
      const client = await connectClient();
      const handler = vi.fn();
      server.on("event.console", handler);
      const event = (depth: number) =>
        `{"jsonrpc":"2.0","id":null,"method":"event.console","params":{"a":${"[".repeat(depth)}${"]".repeat(depth)}}}`;

      client.send(event(MAX_JSON_DEPTH));
      client.send(event(1));
      await expectRoundTrip(client); // frames are ordered, so both events are handled by now

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0][0].params).toEqual({ a: [] });
    });

    it("accepts an inbound frame of exactly the size limit", async () => {
      const client = await connectClient();
      const { id, outcome } = await startRequest(client);
      const empty = JSON.stringify({ jsonrpc: "2.0", id, result: "" });
      const result = "x".repeat(MAX_FRAME_BYTES - empty.length);
      client.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      expect(await outcome).toEqual({ result });
    });

    it("drops a client that sends an oversized frame, and accepts the next one", async () => {
      const client = await connectClient();
      const { outcome } = await startRequest(client);
      const closed = once(client, "close");
      client.send("x".repeat(MAX_FRAME_BYTES + 1));

      expect((await outcome).error.code).toBe(ErrorCodes.NOT_CONNECTED);
      expect((await closed)[0]).toBe(1009); // message too big
      expect(pendingCount()).toBe(0);
      expect(server.isConnected).toBe(false);
      await expectRoundTrip(await connectClient());
    });

    it.each([
      ["ASCII", "x".repeat(64 * 1024)],
      ["multi-byte text that is short enough in characters", "日".repeat(30 * 1024)],
    ])("refuses to send an oversized request of %s, and stays connected", async (_name, expression) => {
      const client = await connectClient();
      const { error } = await request({ expression });
      expect(error.code).toBe(ErrorCodes.INVALID_PARAMS);
      expect(error.message).toContain("byte limit");
      expect(pendingCount()).toBe(0);
      await expectRoundTrip(client);
    });
  });

  describe("rapid connect and disconnect", () => {
    async function expectNoLeaks(): Promise<void> {
      await vi.waitFor(() => expect(socketCount()).toBe(0));
      expect(server.isConnected).toBe(false);
      expect(pendingCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }

    it.each([
      ["closes cleanly", (client: WebSocket) => client.close()],
      ["vanishes", (client: WebSocket) => client.terminate()],
    ])("leaves nothing behind when each client %s mid-request", async (_name, leave) => {
      for (let i = 0; i < 40; i++) {
        const client = await connectClient();
        const outcomes = [request(), request(), request()];
        expect(pendingCount()).toBe(3);
        const closed = once(client, "close");
        leave(client);
        for (const { error } of await Promise.all(outcomes)) {
          expect(error.code).toBe(ErrorCodes.NOT_CONNECTED);
        }
        await closed;
      }
      await expectNoLeaks();
    });

    it("keeps one socket and one timer when clients keep replacing each other", async () => {
      const outcomes: Promise<Outcome>[] = [];
      let client!: WebSocket;
      for (let i = 0; i < 40; i++) {
        client = await connectClient();
        if (i < 39) outcomes.push(request());
      }
      for (const { error } of await Promise.all(outcomes)) {
        expect(error.message).toContain("replaced by a new connection");
      }

      await vi.waitFor(() => expect(socketCount()).toBe(1));
      await expectRoundTrip(client);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1)); // the keepalive

      client.close();
      await expectNoLeaks();
    });

    it("settles on one working client after simultaneous connects", async () => {
      const clients = await Promise.all(Array.from({ length: 25 }, connectClient));
      await vi.waitFor(() => expect(socketCount()).toBe(1));
      await vi.waitFor(() =>
        expect(clients.filter((c) => c.readyState === WebSocket.OPEN)).toHaveLength(1),
      );
      await expectRoundTrip(clients.find((c) => c.readyState === WebSocket.OPEN)!);
    });

    it("releases every timer on stop, and can start again", async () => {
      for (let i = 0; i < 5; i++) {
        const client = await connectClient();
        const outcome = request();
        const closed = once(client, "close");
        const wssClosed = once((server as any).wss, "close");
        server.stop();
        expect((await outcome).error.message).toContain("shutting down");
        await Promise.all([closed, wssClosed]);
        expect(pendingCount()).toBe(0);
        expect(vi.getTimerCount()).toBe(0);

        server.start();
        await once((server as any).wss, "listening");
      }
    });
  });
});

// The extension has no build step or exports, so its scripts run in a context with stubbed
// browser APIs, exactly as shipped.
function loadExtensionScript(file: string, globals: Record<string, unknown>): Context {
  const context = createContext(globals);
  runInContext(readFileSync(new URL(`../extension/${file}`, import.meta.url), "utf8"), context);
  return context;
}

describe("content script serializer", () => {
  const MAX_CALL_CHARS = 32_768;
  const MARKER_ALLOWANCE = 64; // the "...[N more arguments]" entry

  function setup(sendMessage: (message: any) => unknown = () => Promise.resolve()) {
    const sent: any[] = [];
    const listeners: Record<string, (event: any) => void> = {};
    const original = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const context = loadExtensionScript("content-script.js", {
      console: { ...original },
      window: {
        location: { href: `https://example.com/${"p".repeat(10_000)}` },
        addEventListener: (type: string, listener: (event: any) => void) => (listeners[type] = listener),
      },
      chrome: {
        runtime: {
          sendMessage: (message: any) => {
            sent.push(JSON.parse(JSON.stringify(message)));
            return sendMessage(message);
          },
        },
      },
    });
    // Page code must run inside the context, so that its objects have that realm's prototypes
    return { sent, listeners, original, page: (code: string) => runInContext(code, context) };
  }

  const totalChars = (message: any) => message.args.join("").length;

  it.each([
    ["a huge string", "console.log('x'.repeat(5_000_000))"],
    ["a huge string inside an object", "console.log({ a: 'x'.repeat(5_000_000) })"],
    ["text that grows when escaped", "console.log({ a: '\\u0000'.repeat(32_000) })"],
    ["a huge array", "console.log(new Array(1_000_000).fill(1))"],
    ["an object with many keys", "console.log(Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => ['k' + i, i])))"],
    ["a huge key", "console.log({ ['k'.repeat(1_000_000)]: 1 })"],
    ["extreme nesting", "let deep = []; for (let i = 0; i < 100_000; i++) deep = [deep]; console.log(deep)"],
    ["shared references that expand exponentially", "let dag = []; for (let i = 0; i < 7; i++) dag = new Array(100).fill(dag); console.log(dag)"],
    ["too many arguments", "console.log(...new Array(10_000).fill('arg'))"],
    ["many large arguments", "console.log(...new Array(40).fill('x'.repeat(30_000)))"],
    ["an error with a huge message", "console.log(new Error('x'.repeat(5_000_000)))"],
    ["an array of huge BigInts", "console.log(new Array(200).fill(BigInt('9'.repeat(2000))))"],
  ])("bounds %s", (_name, code) => {
    const { sent, page } = setup();
    page(code);
    expect(sent).toHaveLength(1);
    expect(totalChars(sent[0])).toBeGreaterThan(0);
    expect(totalChars(sent[0])).toBeLessThanOrEqual(MAX_CALL_CHARS + MARKER_ALLOWANCE);
  });

  it("passes the containing property key to toJSON", () => {
    const { sent, page } = setup();
    page("console.log({ item: { toJSON(key) { return 'key:' + key; } }, arr: [{ toJSON(key) { return 'idx:' + key; } }] })");
    expect(sent).toHaveLength(1);
    expect(sent[0].args[0]).toContain('"item": "key:item"');
    expect(sent[0].args[0]).toContain('"idx:0"');
    expect(sent[0].args.length).toBeLessThanOrEqual(51);
    expect(sent[0].url.length).toBeLessThanOrEqual(2048);
    expect(sent[0].line.length).toBeLessThanOrEqual(2048);
  });

  it.each([
    ["a circular reference", "const o = { ok: 1 }; o.self = o; console.log(o)", '"self": "[Circular]"'],
    ["a throwing getter", "console.log({ ok: 1, get bad() { throw 1 } })", '"bad": "[Throws]"'],
    ["a throwing toJSON", "console.log({ ok: 1, bad: { toJSON() { throw 1 } } })", '"bad": "[Unserializable]"'],
    ["a revoked proxy", "const r = Proxy.revocable({}, {}); r.revoke(); console.log({ ok: 1, bad: r.proxy })", '"bad": "[Unserializable]"'],
    ["a BigInt", "console.log({ ok: 1, big: 10n })", '"big": "10n"'],
  ])("keeps the rest of the object around %s", (_name, code, expected) => {
    const { sent, page } = setup();
    page(code);
    expect(sent[0].args[0]).toContain('"ok": 1');
    expect(sent[0].args[0]).toContain(expected);
  });

  it("leaves ordinary values readable and always calls the original console", () => {
    const { sent, original, page } = setup();
    page("console.warn('text', 1, null, undefined, { a: [1, 'b'] }, new Date(0))");
    expect(sent[0]).toMatchObject({
      type: "console-log",
      level: "warn",
      args: ["text", "1", "null", "undefined", JSON.stringify({ a: [1, "b"] }, null, 2), "1970-01-01T00:00:00.000Z"],
    });
    expect(original.warn).toHaveBeenCalledTimes(1);
  });

  it("does not recurse when serializing makes the page log again", () => {
    const { sent, original, page } = setup();
    page("const o = { get x() { console.log(o); return 1 } }; console.log(o); console.log('after')");
    expect(sent.map((m) => m.args[0])).toEqual([JSON.stringify({ x: 1 }, null, 2), "after"]);
    expect(original.log).toHaveBeenCalledTimes(3);
  });

  it("never throws into the page or leaves a rejection when the extension is gone", async () => {
    const rejected = Promise.reject(new Error("no receiver"));
    const caught = vi.spyOn(rejected, "catch");
    const asyncFailure = setup(() => rejected);
    asyncFailure.page("console.log(1)");
    expect(caught).toHaveBeenCalledTimes(1);

    const syncFailure = setup(() => {
      throw new Error("Extension context invalidated");
    });
    expect(() => syncFailure.page("console.log(1)")).not.toThrow();
  });

  it("bounds unhandled rejections, including ones whose reason cannot be read", () => {
    const { sent, listeners, page } = setup();
    listeners.unhandledrejection({ reason: page("({ a: 'x'.repeat(5_000_000) })") });
    listeners.unhandledrejection({ reason: page("const p = Proxy.revocable({}, {}); p.revoke(); p.proxy") });
    expect(totalChars(sent[0])).toBeLessThanOrEqual(MAX_CALL_CHARS);
    expect(sent[1].args[0]).toBe("Unhandled Promise Rejection: [Unserializable]");
  });
});

describe("service worker connection handling", () => {
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static all: FakeWebSocket[] = [];
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen?: () => void;
    onclose?: (event: { code: number; reason: string }) => void;
    onmessage?: (event: { data: unknown }) => void;
    constructor(readonly url: string) {
      FakeWebSocket.all.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = FakeWebSocket.CLOSING;
    }
    opened() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }
    closed() {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code: 1006, reason: "" });
    }
  }

  const sockets = () => FakeWebSocket.all;
  const latest = () => sockets()[sockets().length - 1];

  function setup() {
    FakeWebSocket.all = [];
    const messageListeners: ((message: any, sender: any, respond: (r: any) => void) => void)[] = [];
    const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
    const silent = () => {};
    loadExtensionScript("service-worker.js", {
      WebSocket: FakeWebSocket,
      console: { log: silent, warn: silent, error: silent },
      setTimeout,
      clearTimeout,
      chrome: {
        alarms: { create: vi.fn(), onAlarm: event() },
        action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn() },
        runtime: { onStartup: event(), onMessage: { addListener: (l: any) => messageListeners.push(l) } },
        tabs: { onRemoved: event(), onUpdated: event() },
        storage: { local: { get: (_keys: string[], done: (r: object) => void) => done({}) } },
      },
    });
    const message = (body: object, sender: object = {}) => {
      let response: any;
      for (const listener of messageListeners) listener(body, sender, (r) => (response = r));
      return response;
    };
    return { message };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one live socket and no reconnect timer through rapid reconnects", () => {
    const { message } = setup();
    for (let i = 0; i < 30; i++) {
      if (i % 3 === 0) latest().opened();
      expect(message({ type: "reconnect" })).toEqual({ ok: true });
    }
    // The abandoned sockets finish closing only now, and must not trigger reconnects
    for (const socket of sockets().slice(0, -1)) socket.closed();
    latest().opened();

    expect(sockets()).toHaveLength(31);
    expect(sockets().filter((s) => s.readyState === FakeWebSocket.OPEN)).toEqual([latest()]);
    expect(vi.getTimerCount()).toBe(0);
    expect(message({ type: "get-status" }).connected).toBe(true);
  });

  it("schedules a single reconnect when the active socket drops", () => {
    setup();
    latest().opened();
    latest().closed();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(sockets()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores frames from a replaced socket", () => {
    const { message } = setup();
    const old = latest();
    old.opened();
    message({ type: "reconnect" });
    latest().opened();
    old.onmessage?.({ data: "ping" });
    expect([...old.sent, ...latest().sent]).toEqual([]);
    latest().onmessage?.({ data: "ping" });
    expect(latest().sent).toEqual(["pong"]);
  });

  it.each([{ type: "set-port", port: 9999 }, { type: "reconnect" }])(
    "refuses $type from a tab",
    (body) => {
      const { message } = setup();
      expect(message(body, { tab: { id: 1 } }).ok).toBe(false);
      expect(sockets()).toHaveLength(1);
    },
  );

  it.each([80, 65_536, 7483.5, "7483", null])("refuses port %j", (port) => {
    const { message } = setup();
    expect(message({ type: "set-port", port })).toEqual({ ok: false, error: "Invalid port" });
    expect(sockets()).toHaveLength(1);
  });

  it("answers malformed requests with an error and drops frames it cannot answer", () => {
    setup();
    latest().opened();
    for (const data of ["{bad", "null", "[]", "42", '{"id":7}', new ArrayBuffer(4)]) {
      latest().onmessage?.({ data });
    }
    expect(latest().sent).toEqual([]);

    latest().onmessage?.({ data: '{"jsonrpc":"2.0","id":"a","method":"browser.click","params":[]}' });
    expect(JSON.parse(latest().sent[0])).toMatchObject({ id: "a", error: { code: -32600 } });
  });
});
