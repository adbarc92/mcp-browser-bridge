# Security

Browser Bridge gives an MCP client full control of your browser: it can run JavaScript in any
page, using your logged-in sessions. Use a separate browser profile for automation.

## Trust boundaries

```
MCP client ──stdio──> server ──WebSocket 127.0.0.1──> extension ──> web pages
 (trusted)                                                          (untrusted)
```

- **MCP client:** trusted. Whatever it asks for is done, within the checks below.
- **Web pages:** untrusted, including what they log and the content tools return.
- **Other browser extensions:** untrusted.
- **Other programs on this machine:** *not defended against*. See "Known limits".

## Connection checks (`src/ws-server.ts`, `src/validation.ts`)

- The server binds to `127.0.0.1` only.
- `Host` must be `127.0.0.1`, `localhost` or `[::1]` with the server's port. This blocks DNS
  rebinding.
- `Origin` must exactly match this project's extension, whose ID is pinned by the `key` in
  `extension/manifest.json`. A missing `Origin` is refused.
- One client at a time. A new connection replaces the old one, whose requests fail at once and
  whose late frames are ignored.

## Message limits

| Limit | Value | When exceeded |
|-------|-------|---------------|
| Frame from the extension | 100 MiB | Connection closed (1009); the extension reconnects |
| Request to the extension | 100 MiB | Request fails; connection kept |
| JSON nesting in a frame | 128 levels | Message dropped; the request it names fails |
| Nesting of `browser_send_message` data | 128 levels | Tool call fails |
| One forwarded console call | 32,768 characters, 50 arguments | Truncated |
| Console entries kept per tab | 1,000 | Oldest dropped |

## Input checks

- `browser_navigate` opens only absolute `http:` and `https:` URLs.
- `browser_send_message` strips `__proto__`, `constructor` and `prototype` keys.
- The extension answers malformed requests with an error, and accepts port changes and
  reconnects only from its popup, not from tabs.
- The console serializer never throws into the page, whatever is logged.

## Known limits

- **There is no shared secret.** `Host` and `Origin` stop browsers, not programs: a local
  process can forge both and pose as the extension. A local process that takes the port before
  the server does can pose as the server and control the browser.
- **The URL check is not a sandbox.** `browser_evaluate` can navigate or make requests from the
  page.
- **Page content can carry prompt injection.** Text, titles and console output reach the MCP
  client unmodified. Treat them as data, not instructions.
- **Traffic is unencrypted**, but never leaves the loopback interface.

## Reporting a vulnerability

Use "Report a vulnerability" under the Security tab of the
[GitHub repository](https://github.com/adbarc92/mcp-browser-bridge/security). If it is not
available, open an issue asking for a private contact, without including details.
