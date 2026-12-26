import { describe, it, expect, vi } from "vitest";
import { EXTENSION_ORIGIN, MAX_JSON_DEPTH } from "./protocol.js";
import { createMcpServer } from "./mcp-server.js";
import type { BridgeWebSocketServer } from "./ws-server.js";
import {
  exceedsByteLength,
  exceedsDepth,
  isAllowedHost,
  isAllowedOrigin,
  navigationUrlError,
  stripUnsafeKeys,
} from "./validation.js";

const PORT = 7483;

// Built through JSON.parse, which unlike a recursive helper can't overflow the stack
const nestedArray = (depth: number): unknown => JSON.parse("[".repeat(depth) + "]".repeat(depth));

describe("isAllowedHost", () => {
  it.each(["127.0.0.1:7483", "localhost:7483", "LOCALHOST:7483", "[::1]:7483"])(
    "accepts loopback host %j",
    (host) => {
      expect(isAllowedHost(host, PORT)).toBe(true);
    },
  );

  it.each([
    ["a missing header", undefined],
    ["an empty header", ""],
    ["a rebound DNS name", "evil.example:7483"],
    ["a loopback prefix on another domain", "127.0.0.1.evil.example:7483"],
    ["a localhost prefix on another domain", "localhost.evil.example:7483"],
    ["a subdomain of localhost", "evil.localhost:7483"],
    ["another loopback address", "127.0.0.2:7483"],
    ["short-form IPv4", "127.1:7483"],
    ["decimal IPv4", "2130706433:7483"],
    ["the wildcard address", "0.0.0.0:7483"],
    ["unbracketed IPv6", "::1:7483"],
    ["uncompressed IPv6", "[0:0:0:0:0:0:0:1]:7483"],
    ["IPv4-mapped IPv6", "[::ffff:127.0.0.1]:7483"],
    ["a trailing dot", "localhost.:7483"],
    ["a trailing dot on IPv4", "127.0.0.1.:7483"],
    ["leading whitespace", " 127.0.0.1:7483"],
    ["trailing whitespace", "127.0.0.1:7483 "],
    ["a trailing newline", "127.0.0.1:7483\n"],
    ["whitespace before the port", "127.0.0.1 :7483"],
    ["credentials", "user@127.0.0.1:7483"],
    ["a path", "127.0.0.1:7483/"],
    ["two hosts", "127.0.0.1:7483, evil.example"],
    ["no port", "127.0.0.1"],
    ["an empty port", "127.0.0.1:"],
    ["a different port", "127.0.0.1:7484"],
    ["port zero", "127.0.0.1:0"],
    ["an out-of-range port", "127.0.0.1:73019"],
    ["a port with a leading zero", "127.0.0.1:07483"],
    ["a signed port", "127.0.0.1:+7483"],
    ["a hex port", "127.0.0.1:0x1d3b"],
    ["a non-numeric port", "127.0.0.1:abc"],
  ])("refuses %s", (_name, host) => {
    expect(isAllowedHost(host, PORT)).toBe(false);
  });

  it("treats a missing port as 80, which is when clients omit it", () => {
    expect(isAllowedHost("127.0.0.1", 80)).toBe(true);
    expect(isAllowedHost("127.0.0.1:80", 80)).toBe(true);
  });
});

describe("isAllowedOrigin", () => {
  it("accepts an exact match", () => {
    expect(isAllowedOrigin(EXTENSION_ORIGIN, [EXTENSION_ORIGIN])).toBe(true);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an empty string", ""],
    ["the opaque origin", "null"],
    ["a trailing slash", `${EXTENSION_ORIGIN}/`],
    ["a trailing dot", `${EXTENSION_ORIGIN}.`],
    ["a port", `${EXTENSION_ORIGIN}:7483`],
    ["leading whitespace", ` ${EXTENSION_ORIGIN}`],
    ["trailing whitespace", `${EXTENSION_ORIGIN} `],
    ["different case", EXTENSION_ORIGIN.toUpperCase()],
    ["another scheme", EXTENSION_ORIGIN.replace("chrome-extension", "https")],
    ["a joined duplicate header", `${EXTENSION_ORIGIN}, ${EXTENSION_ORIGIN}`],
    ["a loopback page", "http://127.0.0.1:7483"],
    ["an array", [EXTENSION_ORIGIN]],
  ])("refuses %s", (_name, origin) => {
    expect(isAllowedOrigin(origin, [EXTENSION_ORIGIN])).toBe(false);
  });
});

describe("navigationUrlError", () => {
  it.each([
    "https://example.com",
    "http://localhost:3000/path?q=1#hash",
    "HTTPS://EXAMPLE.COM",
    "http://[::1]:3000/",
  ])("allows %s", (url) => {
    expect(navigationUrlError(url)).toBeNull();
  });

  it.each([
    ["javascript:alert(1)", "javascript:"],
    ["  JavaScript:alert(1)", "javascript:"],
    ["java\nscript:alert(1)", "javascript:"],
    ["data:text/html,<script>1</script>", "data:"],
    ["file:///etc/passwd", "file:"],
    ["chrome://settings", "chrome:"],
    [`${EXTENSION_ORIGIN}/popup.html`, "chrome-extension:"],
    ["view-source:https://example.com", "view-source:"],
    ["blob:https://example.com/uuid", "blob:"],
    ["about:blank", "about:"],
    ["ws://127.0.0.1:7483", "ws:"],
  ])("refuses %j", (url, scheme) => {
    expect(navigationUrlError(url)).toContain(`"${scheme}" is not allowed`);
  });

  it.each(["", "example.com", "/relative", "//example.com", "http://", "https://exa mple.com"])(
    "refuses %j as not an absolute URL",
    (url) => {
      expect(navigationUrlError(url)).toContain("Invalid URL");
    },
  );
});

describe("exceedsDepth", () => {
  it.each([null, undefined, 1, "[[[[", true])("treats scalar %j as depth 0", (value) => {
    expect(exceedsDepth(value, 0)).toBe(false);
  });

  it.each([
    ["arrays", (depth: number) => nestedArray(depth)],
    ["objects", (depth: number) => JSON.parse('{"a":'.repeat(depth) + "1" + "}".repeat(depth))],
  ])("allows %s at the limit and refuses one level more", (_name, build) => {
    expect(exceedsDepth(build(MAX_JSON_DEPTH), MAX_JSON_DEPTH)).toBe(false);
    expect(exceedsDepth(build(MAX_JSON_DEPTH + 1), MAX_JSON_DEPTH)).toBe(true);
  });

  it("finds a deep branch among shallow siblings", () => {
    const value = { a: 1, b: [1, 2, { c: [] }], d: nestedArray(20) };
    expect(exceedsDepth(value, 21)).toBe(false);
    expect(exceedsDepth(value, 20)).toBe(true);
  });

  it("does not overflow the stack on extreme depth or width", () => {
    expect(exceedsDepth(nestedArray(100_000), MAX_JSON_DEPTH)).toBe(true);
    expect(exceedsDepth(Array.from({ length: 300_000 }, () => ({})), MAX_JSON_DEPTH)).toBe(false);
  });
});

describe("exceedsByteLength", () => {
  it.each([
    ["ASCII", "abcd", 4],
    ["two-byte characters", "éé", 4],
    ["three-byte characters", "日本", 6],
    ["surrogate pairs", "😀😀", 8],
    ["an empty string", "", 0],
  ])("counts UTF-8 bytes for %s", (_name, text, bytes) => {
    expect(exceedsByteLength(text, bytes)).toBe(false);
    if (bytes > 0) expect(exceedsByteLength(text, bytes - 1)).toBe(true);
  });
});

describe("stripUnsafeKeys", () => {
  it("removes prototype-polluting keys at every level and keeps the rest", () => {
    const input = JSON.parse(
      '{"ok":1,"__proto__":{"polluted":1},"list":[{"constructor":{"prototype":{}},"keep":null}],' +
      '"nested":{"prototype":1,"value":"x"}}',
    );
    const output = stripUnsafeKeys(input);

    expect(JSON.stringify(output)).toBe('{"ok":1,"list":[{"keep":null}],"nested":{"value":"x"}}');
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(Object.hasOwn(input, "__proto__")).toBe(true); // the input is not modified
  });

  it.each([undefined, null, 0, "constructor"])("returns scalar %j unchanged", (value) => {
    expect(stripUnsafeKeys(value)).toBe(value);
  });
});

describe("validation in the MCP tools", () => {
  function setup() {
    const send = vi.fn().mockResolvedValue({});
    const ws = { isConnected: true, send } as unknown as BridgeWebSocketServer;
    const tools = (createMcpServer(ws) as any)._registeredTools;
    return { send, tools };
  }

  it.each(["javascript:alert(1)", "file:///etc/passwd", "example.com"])(
    "browser_navigate refuses %s without contacting the extension",
    async (url) => {
      const { send, tools } = setup();
      const result = await tools.browser_navigate.handler({ url });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Navigation failed");
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("browser_send_message strips unsafe keys", async () => {
    const { send, tools } = setup();
    const data = JSON.parse('{"a":{"__proto__":{"x":1},"b":2}}');
    await tools.browser_send_message.handler({ type: "t", data });

    expect(JSON.stringify(send.mock.calls[0][1])).toBe('{"type":"t","data":{"a":{"b":2}}}');
  });

  it("browser_send_message refuses data nested too deeply", async () => {
    const { send, tools } = setup();
    const result = await tools.browser_send_message.handler({
      type: "t",
      data: { deep: nestedArray(100_000) },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("nested deeper");
    expect(send).not.toHaveBeenCalled();
  });
});
