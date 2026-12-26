import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

describe("logger", () => {
  let lines: string[];

  beforeEach(() => {
    lines = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // The level is read once at import time, so each test loads a fresh copy.
  async function loadLogger(level: string) {
    vi.stubEnv("BRIDGE_LOG_LEVEL", level);
    vi.resetModules();
    return (await import("./logger.js")).logger;
  }

  async function emittedLevels(level: string): Promise<string[]> {
    const logger = await loadLogger(level);
    logger.debug("m");
    logger.info("m");
    logger.warn("m");
    logger.error("m");
    return lines.map((line) => /\[(DEBUG|INFO|WARN|ERROR)\]/.exec(line)![1]);
  }

  it.each([
    ["debug", ["DEBUG", "INFO", "WARN", "ERROR"]],
    ["info", ["INFO", "WARN", "ERROR"]],
    ["warn", ["WARN", "ERROR"]],
    ["error", ["ERROR"]],
    ["", ["INFO", "WARN", "ERROR"]],
  ])("filters by level %j", async (level, expected) => {
    expect(await emittedLevels(level)).toEqual(expected);
  });

  it("accepts levels case-insensitively", async () => {
    expect(await emittedLevels("WARN")).toEqual(["WARN", "ERROR"]);
  });

  it.each(["verbose", "constructor"])("falls back to info for unknown level %j", async (level) => {
    expect(await emittedLevels(level)).toEqual(["INFO", "WARN", "ERROR"]);
  });

  it("writes one timestamped line with JSON data", async () => {
    const logger = await loadLogger("info");
    logger.info("hello", { a: 1 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] \[INFO\] hello \{"a":1\}\n$/);
  });

  it("logs the message of an Error instead of {}", async () => {
    const logger = await loadLogger("info");
    logger.error("Fatal error", new Error("port exploded"));
    expect(lines[0]).toContain("port exploded");
  });

  it("does not throw on data JSON cannot represent", async () => {
    const logger = await loadLogger("info");
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;

    expect(() => logger.warn("circular", circular)).not.toThrow();
    expect(() => logger.warn("bigint", { n: 1n })).not.toThrow();
    expect(lines[0]).toContain("loop");
    expect(lines[1]).toContain("1n");
  });
});
