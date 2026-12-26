// Checks for data crossing the bridge's trust boundary (see docs/SECURITY.md).
// All of these are pure and none throws, so they are safe inside socket callbacks.

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const HTTP_DEFAULT_PORT = 80;

// Blocks DNS rebinding: a page whose hostname was re-pointed at 127.0.0.1 still sends its own
// hostname in Host. Matches the raw header instead of using `new URL`, which would normalize
// away the very things to refuse (whitespace, "127.1", credentials, leading zeros).
export function isAllowedHost(host: unknown, port: number): boolean {
  if (typeof host !== "string") return false;
  const match = LOOPBACK_HOST.exec(host);
  // Clients omit the port only when it is the scheme's default
  return match !== null && Number(match[1] ?? HTTP_DEFAULT_PORT) === port;
}

// Exact match only: no case folding, prefix or pattern matching.
export function isAllowedOrigin(origin: unknown, allowlist: readonly string[]): boolean {
  return typeof origin === "string" && allowlist.includes(origin);
}

const NAVIGABLE_SCHEMES = new Set(["http:", "https:"]);

// Returns why `url` may not be navigated to, or null if it may. The parser strips whitespace
// and control characters the way the browser does, so "java\nscript:" is seen for what it is.
export function navigationUrlError(url: string): string | null {
  let scheme: string;
  try {
    scheme = new URL(url).protocol;
  } catch {
    return "Invalid URL: expected an absolute http:// or https:// URL";
  }
  return NAVIGABLE_SCHEMES.has(scheme)
    ? null
    : `URL scheme "${scheme}" is not allowed: only http:// and https:// URLs can be opened`;
}

// Depth of a scalar is 0, of [] is 1, of [[]] is 2. Iterative, since the values it exists to
// catch are the ones that overflow the stack. Stops at the limit, so depth costs nothing extra.
export function exceedsDepth(value: unknown, maxDepth: number): boolean {
  const isContainer = (v: unknown): v is object => typeof v === "object" && v !== null;
  let level: object[] = isContainer(value) ? [value] : [];
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > maxDepth) return true;
    const next: object[] = [];
    for (const node of level) {
      const children: unknown[] = Array.isArray(node) ? node : Object.values(node);
      for (const child of children) if (isContainer(child)) next.push(child);
    }
    level = next;
  }
  return false;
}

// Measures UTF-8 bytes, which is what goes on the wire; `length` counts UTF-16 units and
// under-reports non-ASCII text by up to 3x.
export function exceedsByteLength(text: string, maxBytes: number): boolean {
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  return Buffer.byteLength(text, "utf8") > maxBytes;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Copies JSON data without the keys that can pollute prototypes when a consumer merges it.
// Recursive, so check exceedsDepth first.
export function stripUnsafeKeys<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((item) => stripUnsafeKeys(item)) as T;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !UNSAFE_KEYS.has(key))
      .map(([key, child]) => [key, stripUnsafeKeys(child)]),
  ) as T;
}
