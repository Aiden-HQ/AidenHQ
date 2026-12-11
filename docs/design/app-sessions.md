# App sessions: the owner's own Claude drives any app

Companion to [access.md](access.md), [app-identity.md](app-identity.md) and [app-doors.md](app-doors.md). The owner's own Claude
(connected through the owner MCP) opens any running app in a real browser as the owner, with full read and write, clicks
through it like a person, and calls its API: end-to-end testing, not screenshots.

## Why not a door or a path under the board

- **No app changes.** Apps from the starter are root-absolute (`/assets/…`, `fetch("/api/…")`, `/.aidenhq/ask`), so they need the
  root of their own origin. A path prefix under the board would break every existing app.
- **Never the board's origin.** Agent-built code never runs on the board's origin: one cookie or script there could drive the
  board as the owner.
- **Every exposure mode.** A door exists only where the exposure has one and needs the owner's own browser sign-in, as does a
  shared app's front door (Access, an identity-aware proxy). The board's origin is the one address the owner's Claude reaches
  in every mode.

So the app's origin exists only inside the owner's browser: a made-up `https://<app>.app-session.invalid` that never resolves.
Playwright routes every request for it to the board, which relays it to the gate, which signs the owner's identity for the app
exactly as for a visitor at its front door.

## The flow

1. **Mint.** The owner MCP's `app_session(app, role?)` (admin only, a write tool, so the bearer is re-checked) asks the kernel
   (`appSession`, `core/src/modhost/gate.ts`). The kernel checks the bearer (a ready admin), that the app runs, and the role:
   `admin` by default, `member`, or one of the app's own manifest roles; never `blocked`. It answers a
   token (`ahqs_` + 32 random bytes), the made-up origin and an end: an hour at most, checked against the owner's account staying live. The session does not follow the MCP bearer: revoking the bearer leaves it valid until its own end or a kernel restart. The
   kernel keeps only the token's hash, in memory (a kernel restart ends every session: call again).
2. **Drive.** The tool's text holds the Playwright snippet: route `app_origin/**` to `relay` (`<board>/mcp/apps/<app>`) with the
   token in `X-AidenHQ-App-Session`, then `page.goto(app_origin)`. It relays with Node's fetch, so the board's address never
   enters the browser's cookie jar and the app's cookies stay on the made-up origin. A fulfilled redirect isn't routed again, so a
   redirect within the app is followed in the handler (a page's through a meta refresh); the token never goes to another origin.
   Service workers are blocked so the route sees every request. curl and fetch send the same header to `relay` + the app's path.
3. **Relay.** The board's `/mcp/apps/<app>/<path>` (bearer-like: the header is the credential, no board cookie is read) goes to the
   gate as host `<app>.app-session.internal`, dropping the board's credentials and every other `x-aidenhq-*` header.
4. **Gate.** For that host the gate asks the kernel (`POST /v1/gate/app-session`, with its own secret) who the token names for this
   app. The check re-reads the owner's account: disabled or no longer the owner, and the session ends. The app's upstream comes from
   the kernel's route table (every enabled app's address). The gate then does what it does for any visitor: its own `/.aidenhq/*`
   paths (the intake included), header stripping (the token never reaches the app), and an identity token (`idp: app-session`, the
   session's role) per request. Writes, upgrades and the intake carry the made-up origin or none (a script); any other Origin is
   refused. App cookies are host-only. `/.auth/*` is a 404.

## Security

- **The token is a bearer credential** for one app, one role, at most an hour, bound to the owner account that asked. It is never
  logged (it travels in a header, not a path), stored only as a hash, and never reaches the app.
- **Never a page on the board's origin.** The board adds `Content-Security-Policy: sandbox` to every relayed answer, so one
  opened at the board's own address runs with an opaque origin (no board cookie, no board API); the snippet drops that one policy
  when it serves the answer on the made-up origin.
- **No new port or public surface.** The board path answers 401 without the header; a browser can't attach a custom header
  cross-origin without a CORS preflight, which the board refuses. The gate's `*.app-session.internal` name is one no front door
  passes on, and the check still needs the token.
- **Only the owner.** Minting needs the owner's MCP bearer; each request re-checks the account through the session.
- **Audit.** The kernel logs each mint and end (account, app, role, end; never the token); the gate logs refusals as for any host.
- **Not supported:** streams: WebSockets and server-sent events (Playwright's routing takes a whole body); an app's own `Authorization` header (the relay uses it);
  a 307/308 on a page's form post (followed as a GET). The intake (`/.aidenhq/ask`) answers as the account's own role on an app
  with a front door (an admin's: admin) and refuses on an app without one, as it does for that app's visitors.
