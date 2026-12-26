// Claude Code Bridge - Content Script
// Intercepts console output and forwards to service worker

(function () {
  "use strict";

  const originalConsole = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    info: console.info.bind(console),
    debug: console.debug.bind(console),
  };

  // Limits for one console call. Whatever is logged, the forwarded entry stays small.
  const MAX_ARGS = 50;
  const MAX_CALL_CHARS = 32768; // all args together
  const MAX_DEPTH = 8;
  const MAX_KEYS = 100; // per object or array
  const MAX_NODES = 2000; // all values visited, so shared references can't blow up
  const MAX_KEY_CHARS = 200;
  const MAX_META_CHARS = 2048; // url and line
  const TRUNCATED = "...[truncated]";

  // The result, marker included, is never longer than `max`.
  function clip(text, max) {
    if (text.length <= max) return text;
    return max > TRUNCATED.length
      ? text.slice(0, max - TRUNCATED.length) + TRUNCATED
      : text.slice(0, max);
  }

  // Copy `value` into plain data that JSON.stringify can handle without running page code.
  // Page objects can throw from anywhere (getters, Proxy traps, even `instanceof` on a
  // revoked Proxy), so each value is read under its own try and a bad one costs only itself.
  function toPlain(value, depth, ancestors, budget, key = "") {
    if (typeof value === "string") {
      const text = clip(value, Math.max(budget.chars, 0));
      budget.chars -= text.length;
      return text;
    }
    if (typeof value === "bigint") {
      const text = clip(`${value}n`, Math.max(budget.chars, 0));
      budget.chars -= text.length;
      return text;
    }
    // Dropped by JSON.stringify, as before. Copying a function named toJSON would run it.
    if (typeof value === "function" || typeof value === "symbol") return undefined;
    if (typeof value !== "object" || value === null) return value;

    try {
      if (ancestors.has(value)) return "[Circular]";
      if (depth >= MAX_DEPTH) return Array.isArray(value) ? "[Array]" : "[Object]";
      if (value instanceof Error) {
        return toPlain(describeError(value), depth, ancestors, budget, key);
      }

      ancestors.add(value);
      try {
        // Date, URL and many library types only have a useful form through toJSON
        if (typeof value.toJSON === "function") {
          const json = value.toJSON(key);
          if (typeof json !== "object" || json === null) {
            return toPlain(json, depth, ancestors, budget, key);
          }
          if (json !== value) {
            if (ancestors.has(json)) return "[Circular]";
            return copyContainer(json, depth, ancestors, budget);
          }
        }
        return copyContainer(value, depth, ancestors, budget);
      } finally {
        ancestors.delete(value);
      }
    } catch {
      return "[Unserializable]";
    }
  }

  function copyContainer(source, depth, ancestors, budget) {
    const spent = () => budget.nodes <= 0 || budget.chars <= 0;
    const copyChild = (key) => {
      budget.nodes--;
      let child;
      try {
        child = source[key];
      } catch {
        return "[Throws]";
      }
      return toPlain(child, depth + 1, ancestors, budget, String(key));
    };

    if (Array.isArray(source)) {
      const out = [];
      const length = source.length;
      for (let i = 0; i < length; i++) {
        if (i >= MAX_KEYS || spent()) {
          out.push(`...[${length - i} more]`);
          break;
        }
        out.push(copyChild(i));
      }
      return out;
    }

    // No prototype, so that a "__proto__" key is stored like any other
    const out = Object.create(null);
    let visited = 0;
    // Read lazily, one key at a time, so that no value past the limits is ever touched
    for (const key in source) {
      if (visited++ >= MAX_KEYS || spent()) {
        out["..."] = "[truncated]";
        break;
      }
      if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
      const name = clip(key, MAX_KEY_CHARS);
      budget.chars -= name.length;
      out[name] = copyChild(key);
    }
    return out;
  }

  function describeError(error) {
    return `${error.name}: ${error.message}${error.stack ? "\n" + error.stack : ""}`;
  }

  // Always returns a string of at most `max` characters, and never throws.
  function serialize(arg, max) {
    try {
      if (typeof arg === "string") return clip(arg, max);
      if (typeof arg === "function") return clip(`[Function: ${arg.name || "anonymous"}]`, max);
      if (typeof arg !== "object" || arg === null) return clip(String(arg), max);

      const plain = toPlain(arg, 0, new Set(), { nodes: MAX_NODES, chars: max });
      // Escapes and indentation can still expand the text, hence the final clip
      return clip(typeof plain === "string" ? plain : JSON.stringify(plain, null, 2) ?? "undefined", max);
    } catch {
      return clip("[Unserializable]", max);
    }
  }

  function serializeArgs(args) {
    const out = [];
    let remaining = MAX_CALL_CHARS;
    for (let i = 0; i < args.length; i++) {
      if (i >= MAX_ARGS || remaining <= 0) {
        out.push(`...[${args.length - i} more arguments]`);
        break;
      }
      const text = serialize(args[i], remaining);
      remaining -= text.length;
      out.push(text);
    }
    return out;
  }

  // Never throws into the page, and never leaves a rejected promise behind: that would raise
  // `unhandledrejection`, which is itself forwarded through here.
  function forward(level, args, line) {
    try {
      const sent = chrome.runtime.sendMessage({
        type: "console-log",
        level,
        args,
        timestamp: Date.now(),
        url: clip(window.location.href, MAX_META_CHARS),
        line: clip(line, MAX_META_CHARS),
      });
      sent?.catch(() => {});
    } catch {
      // Extension context invalidated - ignore
    }
  }

  // Serializing can run page code (getters, toJSON) that logs again. Forwarding those nested
  // calls could recurse forever, so they only reach the original console.
  let serializing = false;

  function intercept(level) {
    return function (...args) {
      // Call original
      originalConsole[level](...args);

      if (serializing) return;
      serializing = true;
      try {
        const line = new Error().stack?.split("\n")[2]?.trim() || "";
        forward(level, serializeArgs(args), line);
      } catch {
        // Never let logging break the page
      } finally {
        serializing = false;
      }
    };
  }

  console.log = intercept("log");
  console.warn = intercept("warn");
  console.error = intercept("error");
  console.info = intercept("info");
  console.debug = intercept("debug");

  // Capture uncaught errors
  window.addEventListener("error", (event) => {
    try {
      forward(
        "error",
        serializeArgs([
          `Uncaught ${event.error?.name || "Error"}: ${event.message}`,
          event.filename ? `at ${event.filename}:${event.lineno}:${event.colno}` : "",
        ]),
        `${event.filename}:${event.lineno}`,
      );
    } catch {
      // ignore
    }
  });

  // Capture unhandled promise rejections
  window.addEventListener("unhandledrejection", (event) => {
    let message = "[Unserializable]";
    let line = "";
    try {
      const reason = event.reason;
      message = reason instanceof Error
        ? `${reason.name}: ${reason.message}`
        : serialize(reason, MAX_CALL_CHARS);
      line = String(reason?.stack?.split("\n")[1]?.trim() || "");
    } catch {
      // Report the rejection even when its reason can't be read
    }
    forward("error", serializeArgs([`Unhandled Promise Rejection: ${message}`]), line);
  });
})();
