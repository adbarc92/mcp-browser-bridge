import { inspect } from "node:util";

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// An unrecognized level must not silence the logger, so it falls back to "info".
function parseLevel(value: string | undefined): LogLevel {
  const level = value?.trim().toLowerCase() ?? "";
  return Object.hasOwn(LEVEL_ORDER, level) ? (level as LogLevel) : "info";
}

const minLevel: LogLevel = parseLevel(process.env.BRIDGE_LOG_LEVEL);

// Must never throw: loggers are called from socket callbacks and catch blocks.
function formatData(data: unknown): string {
  // JSON.stringify(new Error("x")) is "{}", which hides the failure being logged.
  if (data instanceof Error) return data.stack || `${data.name}: ${data.message}`;
  try {
    return JSON.stringify(data) ?? inspect(data);
  } catch {
    return inspect(data); // circular structures, BigInt
  }
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[minLevel];
}

function log(level: LogLevel, message: string, data?: unknown): void {
  if (!shouldLog(level)) return;
  const timestamp = new Date().toISOString();
  const prefix = `[${timestamp}] [${level.toUpperCase()}]`;
  const line = data !== undefined
    ? `${prefix} ${message} ${formatData(data)}`
    : `${prefix} ${message}`;
  process.stderr.write(line + "\n");
}

export const logger = {
  debug: (msg: string, data?: unknown) => log("debug", msg, data),
  info: (msg: string, data?: unknown) => log("info", msg, data),
  warn: (msg: string, data?: unknown) => log("warn", msg, data),
  error: (msg: string, data?: unknown) => log("error", msg, data),
};
