import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpServer } from "./mcp-server.js";
import { BridgeWebSocketServer } from "./ws-server.js";

function mockWs(overrides: Partial<BridgeWebSocketServer> = {}): BridgeWebSocketServer {
  return {
    isConnected: true,
    send: vi.fn().mockResolvedValue({}),
    ...overrides,
  } as unknown as BridgeWebSocketServer;
}

function getTools(mcp: McpServer): Record<string, any> {
  return (mcp as any)._registeredTools;
}

function getPrompts(mcp: McpServer): Record<string, any> {
  return (mcp as any)._registeredPrompts;
}

describe("createMcpServer", () => {
  let ws: BridgeWebSocketServer;
  let mcp: McpServer;

  beforeEach(() => {
    ws = mockWs();
    mcp = createMcpServer(ws);
  });

  describe("tool registration", () => {
    const expectedTools = [
      "browser_status",
      "browser_navigate",
      "browser_screenshot",
      "browser_evaluate",
      "browser_click",
      "browser_fill",
      "browser_get_content",
      "browser_get_tabs",
      "browser_get_console",
      "browser_wait_for",
      "browser_send_message",
    ];

    it("registers all 11 browser tools", () => {
      const tools = getTools(mcp);
      for (const name of expectedTools) {
        expect(tools[name], `missing tool: ${name}`).toBeDefined();
      }
    });

    it("registers no extra tools", () => {
      const tools = getTools(mcp);
      expect(Object.keys(tools).sort()).toEqual(expectedTools.sort());
    });
  });

  describe("prompt registration", () => {
    it("registers browse and qa-runner prompts", () => {
      const prompts = getPrompts(mcp);
      expect(prompts.browse).toBeDefined();
      expect(prompts["qa-runner"]).toBeDefined();
    });
  });

  describe("browser_status", () => {
    it("returns connected: false when extension is not connected", async () => {
      const disconnectedWs = mockWs({ isConnected: false });
      const server = createMcpServer(disconnectedWs);
      const tool = getTools(server).browser_status;

      const result = await tool.handler({});
      const parsed = JSON.parse(result.content[0].text);

      expect(parsed.connected).toBe(false);
      expect(parsed.message).toContain("No Chrome extension connected");
    });

    it("includes the refused-extension hint when an extension was turned away", async () => {
      const hint = "An extension (chrome-extension://old) tried to connect and was refused.";
      const disconnectedWs = mockWs({ isConnected: false, refusedExtensionHint: hint });
      const server = createMcpServer(disconnectedWs);
      const tool = getTools(server).browser_status;

      const result = await tool.handler({});
      const parsed = JSON.parse(result.content[0].text);

      expect(parsed.connected).toBe(false);
      expect(parsed.message).toContain("No Chrome extension connected");
      expect(parsed.message).toContain(hint);
    });

    it("returns connected: true with status data when connected", async () => {
      const statusData = { activeTab: { id: 1, url: "https://example.com", title: "Example" } };
      const connectedWs = mockWs({ send: vi.fn().mockResolvedValue(statusData) });
      const server = createMcpServer(connectedWs);
      const tool = getTools(server).browser_status;

      const result = await tool.handler({});
      const parsed = JSON.parse(result.content[0].text);

      expect(parsed.connected).toBe(true);
      expect(parsed.activeTab.url).toBe("https://example.com");
    });
  });

  describe("browser_navigate", () => {
    it("sends navigate request with url and tabId", async () => {
      const tool = getTools(mcp).browser_navigate;

      await tool.handler({ url: "https://example.com", tabId: 5 });

      expect(ws.send).toHaveBeenCalledWith("browser.navigate", { url: "https://example.com", tabId: 5 });
    });

    it("returns error text on failure", async () => {
      const failWs = mockWs({ send: vi.fn().mockRejectedValue({ message: "Tab not found" }) });
      const server = createMcpServer(failWs);
      const tool = getTools(server).browser_navigate;

      const result = await tool.handler({ url: "https://example.com" });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Navigation failed");
    });
  });

  describe("browser_screenshot", () => {
    it("returns an image content block on success", async () => {
      const screenshotWs = mockWs({
        send: vi.fn().mockResolvedValue({ data: "base64data", mimeType: "image/png" }),
      });
      const server = createMcpServer(screenshotWs);
      const tool = getTools(server).browser_screenshot;

      const result = await tool.handler({});

      expect(result.content[0].type).toBe("image");
      expect(result.content[0].data).toBe("base64data");
      expect(result.content[0].mimeType).toBe("image/png");
    });
  });

  describe("browser_evaluate", () => {
    it("sends the expression to the extension", async () => {
      const tool = getTools(mcp).browser_evaluate;

      await tool.handler({ expression: "document.title" });

      expect(ws.send).toHaveBeenCalledWith("browser.evaluate", { expression: "document.title", tabId: undefined });
    });
  });

  describe("browser_click", () => {
    it("sends the selector to the extension", async () => {
      const tool = getTools(mcp).browser_click;

      await tool.handler({ selector: "[data-testid='submit']" });

      expect(ws.send).toHaveBeenCalledWith("browser.click", { selector: "[data-testid='submit']", tabId: undefined });
    });
  });

  describe("browser_fill", () => {
    it("sends selector and value to the extension", async () => {
      const tool = getTools(mcp).browser_fill;

      await tool.handler({ selector: "#email", value: "test@example.com" });

      expect(ws.send).toHaveBeenCalledWith("browser.fill", { selector: "#email", value: "test@example.com", tabId: undefined });
    });
  });

  describe("browser_get_content", () => {
    it("returns formatted text with url and title", async () => {
      const contentWs = mockWs({
        send: vi.fn().mockResolvedValue({
          content: "Hello World",
          url: "https://example.com",
          title: "Example",
        }),
      });
      const server = createMcpServer(contentWs);
      const tool = getTools(server).browser_get_content;

      const result = await tool.handler({});

      expect(result.content[0].text).toContain("URL: https://example.com");
      expect(result.content[0].text).toContain("Title: Example");
      expect(result.content[0].text).toContain("Hello World");
    });
  });

  describe("browser_wait_for", () => {
    it("passes custom timeout to ws.send with padding", async () => {
      const tool = getTools(mcp).browser_wait_for;

      await tool.handler({ selector: ".loaded", timeout: 10000 });

      expect(ws.send).toHaveBeenCalledWith(
        "browser.waitFor",
        { selector: ".loaded", tabId: undefined, timeout: 10000 },
        15000 // timeout + 5000 padding
      );
    });

    it("uses default 30s timeout when not specified", async () => {
      const tool = getTools(mcp).browser_wait_for;

      await tool.handler({ selector: ".loaded" });

      expect(ws.send).toHaveBeenCalledWith(
        "browser.waitFor",
        { selector: ".loaded", tabId: undefined, timeout: 30000 },
        35000
      );
    });

    it.each([0, -1, -10_000])("uses the default for non-positive timeout %d", async (timeout) => {
      await getTools(mcp).browser_wait_for.handler({ selector: ".loaded", timeout });

      expect(ws.send).toHaveBeenCalledWith(
        "browser.waitFor",
        { selector: ".loaded", tabId: undefined, timeout: 30000 },
        35000
      );
    });

    it("caps a huge timeout so neither side's setTimeout overflows", async () => {
      await getTools(mcp).browser_wait_for.handler({ selector: ".loaded", timeout: 1e12 });

      const maxDelay = 2 ** 31 - 1;
      expect(ws.send).toHaveBeenCalledWith(
        "browser.waitFor",
        { selector: ".loaded", tabId: undefined, timeout: maxDelay - 5000 },
        maxDelay
      );
    });
  });

  describe("unexpected extension results", () => {
    it.each([
      ["null", null],
      ["an empty object", {}],
      ["a missing mimeType", { data: "aGVsbG8=" }],
    ])("reports a screenshot result of %s as an error", async (_name, value) => {
      const server = createMcpServer(mockWs({ send: vi.fn().mockResolvedValue(value) }));

      const result = await getTools(server).browser_screenshot.handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].type).toBe("text");
      expect(result.content[0].text).toContain("Screenshot failed");
    });

    it("renders missing page content as empty rather than 'undefined'", async () => {
      const server = createMcpServer(mockWs({
        send: vi.fn().mockResolvedValue({ url: "https://example.com", title: "Icon" }),
      }));

      const result = await getTools(server).browser_get_content.handler({ selector: "svg" });

      expect(result.isError).toBe(false);
      expect(result.content[0].text).toBe("URL: https://example.com\nTitle: Icon\n\n");
    });

    it("reports a failed status check as an error", async () => {
      const server = createMcpServer(mockWs({
        send: vi.fn().mockRejectedValue({ code: -32001, message: "Extension disconnected" }),
      }));

      const result = await getTools(server).browser_status.handler({});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Extension disconnected");
    });
  });
});

// Drives the server through a real MCP client, so argument validation and result schemas apply.
describe("MCP client integration", () => {
  const open: Array<{ close(): Promise<void> }> = [];

  async function connect(ws: BridgeWebSocketServer): Promise<Client> {
    const server = createMcpServer(ws);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    open.push(client, server);
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
  }

  afterEach(async () => {
    await Promise.all(open.splice(0).map((c) => c.close()));
  });

  // The SDK may report a bad call as a protocol error or as an `isError` result depending on
  // its version. Either is a refusal; what matters is that it isn't accepted.
  async function refusal(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
    try {
      const result: any = await client.callTool({ name, arguments: args });
      return result.isError ? result.content[0].text : "ACCEPTED";
    } catch (err: any) {
      return err.message;
    }
  }

  const VALID_CALLS: Array<[string, Record<string, unknown>]> = [
    ["browser_navigate", { url: "https://example.com" }],
    ["browser_screenshot", {}],
    ["browser_evaluate", { expression: "1" }],
    ["browser_click", { selector: "#a" }],
    ["browser_fill", { selector: "#a", value: "" }],
    ["browser_get_content", {}],
    ["browser_get_tabs", {}],
    ["browser_get_console", {}],
    ["browser_wait_for", { selector: "#a" }],
    ["browser_send_message", { type: "x" }],
  ];

  it.each(VALID_CALLS)("%s returns an actionable error when disconnected", async (name, args) => {
    const client = await connect(new BridgeWebSocketServer()); // never started: no sockets

    const result: any = await client.callTool({ name, arguments: args });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("No Chrome extension connected");
  });

  it("browser_status reports disconnection as a normal result", async () => {
    const client = await connect(new BridgeWebSocketServer());

    const result: any = await client.callTool({ name: "browser_status", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text).connected).toBe(false);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["browser_navigate", {}, "url"],
    ["browser_navigate", { url: 42 }, "url"],
    ["browser_navigate", { url: "https://example.com", tabId: "5" }, "tabId"],
    ["browser_screenshot", { format: "gif" }, "format"],
    ["browser_screenshot", { format: "jpeg", quality: 101 }, "quality"],
    ["browser_screenshot", { format: "jpeg", quality: -1 }, "quality"],
    ["browser_evaluate", {}, "expression"],
    ["browser_click", { selector: null }, "selector"],
    ["browser_fill", { selector: "#a" }, "value"],
    ["browser_get_content", { format: "markdown" }, "format"],
    ["browser_get_console", { clear: "yes" }, "clear"],
    ["browser_wait_for", { selector: "#a", timeout: "10" }, "timeout"],
    ["browser_send_message", { type: "x", data: "not-an-object" }, "data"],
  ])("%s refuses %j without contacting the extension", async (name, args, field) => {
    const ws = mockWs();
    const client = await connect(ws);

    const message = await refusal(client, name, args);

    expect(message).not.toBe("ACCEPTED");
    expect(message).toContain(field);
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("refuses an unknown tool", async () => {
    const ws = mockWs();
    const client = await connect(ws);

    expect(await refusal(client, "browser_nope", {})).toContain("browser_nope");
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("delivers a screenshot as a valid image block", async () => {
    const client = await connect(mockWs({
      send: vi.fn().mockResolvedValue({ data: "aGVsbG8=", mimeType: "image/png" }),
    }));

    const result: any = await client.callTool({ name: "browser_screenshot", arguments: {} });

    expect(result.content).toEqual([{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
  });

  it("lists identical tools and prompts on every call and every server instance", async () => {
    const first = await connect(mockWs());
    const second = await connect(mockWs({ isConnected: false }));

    const tools = await first.listTools();
    expect(await first.listTools()).toEqual(tools);
    expect(await second.listTools()).toEqual(tools);

    const prompts = await first.listPrompts();
    expect(await first.listPrompts()).toEqual(prompts);
    expect(await second.listPrompts()).toEqual(prompts);
  });

  it("advertises exactly the required arguments for each tool", async () => {
    const client = await connect(mockWs());
    const { tools } = await client.listTools();

    const required = Object.fromEntries(
      tools.map((t) => [t.name, [...(t.inputSchema.required ?? [])].sort()]),
    );
    expect(required).toEqual({
      browser_status: [],
      browser_navigate: ["url"],
      browser_screenshot: [],
      browser_evaluate: ["expression"],
      browser_click: ["selector"],
      browser_fill: ["selector", "value"],
      browser_get_content: [],
      browser_get_tabs: [],
      browser_get_console: [],
      browser_wait_for: ["selector"],
      browser_send_message: ["type"],
    });
  });

  it("serves prompts with optional arguments and refuses unknown ones", async () => {
    const client = await connect(mockWs());

    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["browse", "qa-runner"]);
    for (const prompt of prompts) {
      expect(prompt.arguments).toHaveLength(1);
      expect(prompt.arguments![0].required).toBeFalsy();
    }

    const result: any = await client.getPrompt({ name: "browse", arguments: { task: "Open the docs" } });
    expect(result.messages[0].content.text).toContain("## Task: Open the docs");

    await expect(client.getPrompt({ name: "nope", arguments: {} })).rejects.toThrow("nope");
  });

  it("only mentions registered tools in its prompts", async () => {
    const client = await connect(mockWs());
    const registered = new Set((await client.listTools()).tools.map((t) => t.name));

    for (const name of ["browse", "qa-runner"]) {
      const result: any = await client.getPrompt({ name, arguments: {} });
      const mentioned: string[] = result.messages[0].content.text.match(/\bbrowser_[a-z_]+/g);
      expect(mentioned.length).toBeGreaterThan(0);
      expect(mentioned.filter((tool) => !registered.has(tool))).toEqual([]);
    }
  });
});
