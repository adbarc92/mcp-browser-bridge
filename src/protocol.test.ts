import { describe, it, expect, vi, afterEach } from "vitest";
import {
  DEFAULT_TIMEOUT_MS,
  ErrorCodes,
  EXTENSION_ID,
  EXTENSION_ORIGIN,
  MAX_TIMEOUT_MS,
  METHODS,
  SCREENSHOT_TIMEOUT_MS,
} from "./protocol.js";

// These values are shared with the separately installed extension, so changing one is a
// breaking protocol change rather than a refactor.
describe("protocol contract", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("pins the wire method names", () => {
    expect(METHODS).toEqual({
      NAVIGATE: "browser.navigate",
      SCREENSHOT: "browser.screenshot",
      EVALUATE: "browser.evaluate",
      CLICK: "browser.click",
      FILL: "browser.fill",
      GET_CONTENT: "browser.getContent",
      GET_TABS: "browser.getTabs",
      GET_CONSOLE: "browser.getConsole",
      WAIT_FOR: "browser.waitFor",
      CONNECTION_STATUS: "connection.status",
      CUSTOM_MESSAGE: "browser.sendMessage",
      EVENT_CONSOLE: "event.console",
      EVENT_TAB_UPDATED: "event.tabUpdated",
      EVENT_TAB_REMOVED: "event.tabRemoved",
    });
  });

  it("pins the error codes", () => {
    expect(ErrorCodes).toEqual({
      PARSE_ERROR: -32700,
      INVALID_REQUEST: -32600,
      METHOD_NOT_FOUND: -32601,
      INVALID_PARAMS: -32602,
      INTERNAL_ERROR: -32603,
      TIMEOUT: -32000,
      NOT_CONNECTED: -32001,
      ELEMENT_NOT_FOUND: -32002,
      EXECUTION_ERROR: -32003,
    });
  });

  it("uses a well-formed extension ID and origin", () => {
    expect(EXTENSION_ID).toMatch(/^[a-p]{32}$/);
    expect(EXTENSION_ORIGIN).toBe(`chrome-extension://${EXTENSION_ID}`);
  });

  it("keeps timeouts within setTimeout's range", () => {
    expect(MAX_TIMEOUT_MS).toBe(2 ** 31 - 1);
    expect(DEFAULT_TIMEOUT_MS).toBeLessThan(SCREENSHOT_TIMEOUT_MS);
    expect(SCREENSHOT_TIMEOUT_MS).toBeLessThan(MAX_TIMEOUT_MS);
  });

  it.each([
    ["", 7483],
    ["9001", 9001],
  ])("reads WS_PORT from BRIDGE_WS_PORT=%j", async (value, expected) => {
    vi.stubEnv("BRIDGE_WS_PORT", value);
    vi.resetModules();
    const { WS_PORT } = await import("./protocol.js");
    expect(WS_PORT).toBe(expected);
  });
});
