#!/usr/bin/env node
// Benchmarks the built server (dist/) and the shipped content script. Run `npm run build` first.
//
//   node scripts/perf-bench.mjs             print results
//   node scripts/perf-bench.mjs --ratchet   also exit 1 on a regression or leak
//   node scripts/perf-bench.mjs --update    lower the baseline to any better results
//
// Timings are ratios to a reference workload measured alongside them, so the baseline in
// perf-baseline.json holds across machines. Lower is better. Leak counts must be exactly 0.

import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createContext, runInContext } from "node:vm";
import { WebSocket, WebSocketServer } from "ws";

const TOLERANCE = 2; // times the baseline; wide, to allow for noise and other Node versions
const BATCHES = 15;
const BASELINE = new URL("./perf-baseline.json", import.meta.url);
const DIST = new URL("../dist/", import.meta.url);

const flags = new Set(process.argv.slice(2));
for (const flag of flags) {
  if (flag !== "--ratchet" && flag !== "--update") fail(`Unknown option: ${flag}`);
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  return port;
}

function median(values) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function timed(work) {
  const start = performance.now();
  await work();
  return performance.now() - start;
}

// Interleaving the two means that a slow spell on the machine affects both
async function compare(subject, reference) {
  await subject(); // warm up
  await reference();
  const subjectMs = [];
  const ratios = [];
  for (let i = 0; i < BATCHES; i++) {
    const referenceMs = await timed(reference);
    const ms = await timed(subject);
    subjectMs.push(ms);
    ratios.push(ms / referenceMs);
  }
  return { ratio: median(ratios), ms: median(subjectMs) };
}

if (!existsSync(new URL("validation.js", DIST))) fail("dist/ is missing or stale: run `npm run build` first");

// Both are read when the modules load
const port = await freePort();
process.env.BRIDGE_WS_PORT = String(port);
process.env.BRIDGE_LOG_LEVEL = "error";
const { BridgeWebSocketServer } = await import(new URL("ws-server.js", DIST));
const { EXTENSION_ORIGIN, MAX_FRAME_BYTES, MAX_JSON_DEPTH } = await import(new URL("protocol.js", DIST));
const { exceedsByteLength, exceedsDepth } = await import(new URL("validation.js", DIST));

async function connect(url) {
  const client = new WebSocket(url, { origin: EXTENSION_ORIGIN });
  await once(client, "open");
  return client;
}

// Request round trips through the bridge, against bare `ws` echoing the same sort of frame
async function benchRoundTrip(server) {
  const ROUND_TRIPS = 300;
  const extension = await connect(`ws://127.0.0.1:${port}`);
  extension.on("message", (data) => {
    const raw = data.toString();
    if (raw === "ping") return;
    extension.send(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(raw).id, result: { ok: true } }));
  });

  const echo = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(echo, "listening");
  echo.on("connection", (ws) => ws.on("message", (data) => ws.send(data.toString())));
  const raw = await connect(`ws://127.0.0.1:${echo.address().port}`);
  const frame = JSON.stringify({ jsonrpc: "2.0", id: "x".repeat(36), method: "browser.click", params: { selector: "#a" } });

  try {
    const result = await compare(
      async () => {
        for (let i = 0; i < ROUND_TRIPS; i++) await server.send("browser.click", { selector: "#a" });
      },
      async () => {
        for (let i = 0; i < ROUND_TRIPS; i++) {
          const reply = once(raw, "message");
          raw.send(frame);
          await reply;
        }
      },
    );
    return { ratio: result.ratio, detail: `${((result.ms / ROUND_TRIPS) * 1000).toFixed(0)} us per request` };
  } finally {
    raw.terminate();
    echo.close();
    const closed = once(extension, "close");
    extension.close();
    await closed;
  }
}

// What the depth and size checks add to a frame that has to be parsed anyway
async function benchValidation() {
  const logs = Array.from({ length: 3000 }, (_, i) => ({
    level: "log", args: [`entry ${i}`, "x".repeat(100)], timestamp: i, url: "https://example.com/", line: "at main.js:1:1",
  }));
  const frame = JSON.stringify({ jsonrpc: "2.0", id: "a", result: { logs } });
  const parsed = JSON.parse(frame);
  const REPEAT = 20;
  const result = await compare(
    () => {
      for (let i = 0; i < REPEAT; i++) {
        if (exceedsDepth(parsed, MAX_JSON_DEPTH) || exceedsByteLength(frame, MAX_FRAME_BYTES)) throw new Error("refused");
      }
    },
    () => {
      for (let i = 0; i < REPEAT; i++) JSON.parse(frame);
    },
  );
  return { ratio: result.ratio, detail: `${(result.ms / REPEAT).toFixed(2)} ms per ${(frame.length / 1024).toFixed(0)} KB frame` };
}

// What logging a large object costs the page, against stringifying a fixed 1000-entry array
async function benchSerializer() {
  let chars = 0;
  const noop = () => {};
  const context = createContext({
    console: { log: noop, warn: noop, error: noop, info: noop, debug: noop },
    window: { location: { href: "https://example.com/" }, addEventListener: noop },
    chrome: { runtime: { sendMessage: (message) => void (chars = message.args.join("").length) } },
  });
  runInContext(readFileSync(new URL("../extension/content-script.js", import.meta.url), "utf8"), context);
  const logLarge = runInContext(
    `const large = Array.from({ length: 5000 }, (_, i) => ({ i, name: "item " + i, tags: ["a", "b"] }));
     () => console.log(large)`,
    context,
  );
  const fixed = Array.from({ length: 1000 }, (_, i) => ({ i, name: `item ${i}`, tags: ["a", "b"] }));
  const REPEAT = 50;
  const result = await compare(
    () => {
      for (let i = 0; i < REPEAT; i++) logLarge();
    },
    () => {
      for (let i = 0; i < REPEAT; i++) JSON.stringify(fixed, null, 2);
    },
  );
  if (chars === 0) throw new Error("The content script forwarded nothing");
  return { ratio: result.ratio, detail: `${((result.ms / REPEAT) * 1000).toFixed(0)} us per call, ${chars} chars forwarded` };
}

// Clients that disconnect mid-request. Returns how many requests, sockets and timers are left.
async function countChurnLeaks(server) {
  const CYCLES = 100;
  for (let i = 0; i < CYCLES; i++) {
    const client = await connect(`ws://127.0.0.1:${port}`);
    const outcome = server.send("browser.getTabs").then(() => "resolved", () => "rejected");
    const closed = once(client, "close");
    if (i % 2) client.close();
    else client.terminate();
    if ((await outcome) !== "rejected") throw new Error("An abandoned request resolved");
    await closed;
  }
  const deadline = performance.now() + 2000;
  while (server.wss.clients.size > 0 && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const count = server.pendingRequests.size + server.wss.clients.size + (server.keepaliveTimer ? 1 : 0);
  return { count, detail: `${CYCLES} connect/disconnect cycles` };
}

const server = new BridgeWebSocketServer();
server.start();
await once(server.wss, "listening");

const timings = {};
let leaks;
try {
  timings.roundTrip = await benchRoundTrip(server);
  timings.validation = await benchValidation();
  timings.serializer = await benchSerializer();
  leaks = await countChurnLeaks(server);
} finally {
  server.stop();
}

const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const failures = [];

for (const [name, { ratio, detail }] of Object.entries(timings)) {
  const base = baseline[name];
  const known = typeof base === "number" && base > 0;
  console.log(`${name.padEnd(12)} ${ratio.toFixed(3).padStart(7)}x  limit ${known ? `${(base * TOLERANCE).toFixed(3)}x` : "none"}  (${detail})`);
  if (!known) failures.push(`${name}: no baseline; run with --update`);
  else if (!(ratio <= base * TOLERANCE)) failures.push(`${name}: ${ratio.toFixed(3)}x is over ${(base * TOLERANCE).toFixed(3)}x`);
}
console.log(`${"leaks".padEnd(12)} ${String(leaks.count).padStart(7)}   limit 0  (${leaks.detail})`);
if (leaks.count !== 0) failures.push(`leaks: ${leaks.count} left behind`);

if (flags.has("--update")) {
  const next = Object.fromEntries(
    Object.entries(timings).map(([name, { ratio }]) => [name, Number(Math.min(baseline[name] ?? Infinity, ratio).toFixed(4))]),
  );
  writeFileSync(BASELINE, JSON.stringify(next, null, 2) + "\n");
  console.log("Baseline updated");
}

if (flags.has("--ratchet")) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  if (failures.length > 0) process.exitCode = 1;
  else console.log("Ratchet passed");
}
