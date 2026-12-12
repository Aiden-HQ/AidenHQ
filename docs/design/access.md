# Access: who can reach what

Two surfaces, two audiences. The board (owner UI and approvals) is for signed-in accounts only. Shared apps built by agents can
also be opened by other people in a browser, through one small gate. Nothing else is exposed: the board is never reachable
through the gate, and the host opens only SSH plus what its exposure mode needs.

## Overview

```
browser -> Cloudflare Access (optional per login mode) -> Tunnel -> cloudflared (outbound only)
        -> gate -> the app
owner   -> the exposure mode's front door -> board -> Better Auth session on every route
```

Sharing is optional. An app is shared when the owner gives it a host (`share.host`, on the board's Apps page). Without one, the
gate still serves each exposed app to the owner only, at `<app>.localhost:3130` or `<app>.<ip-with-dashes>.sslip.io`
([app-doors.md](app-doors.md)).

## Inbound and credentials, in full

The invariant (`[R:safety.inbound]`): every route on the board needs a signed-in account, and no process on the host runs repo
code. The full account, as built:

Sign-in is the open path; the host's shared loopback is no trust boundary. Accounts are Better Auth in the kernel (password and
an authenticator, or with `login: oidc` one identity provider bound to the owner's issuer and subject: no password, no other
account), stored in Postgres (`core.users` and the `auth` schema, ADR 0011). Cards are decided by channel token, by a paired
device, or by a signed-in account through the board, the one approvals UI (the board session on a card's Approve or Reject, one
or a batch, or the MCP token at the board's `/mcp`). Each app's admins manage its access on the My apps host's `/access`. App
hosts get host-only `__Host-` cookies through a one-time handoff, never a shared cookie. Every agent job and every check runs in
an agent computer (gVisor box, `core/launcher/`); no process on the host runs repo code. A job box's only credential is its
kernel job token (`ahqj_`), with two exceptions: an agent job's box asks the kernel for a one-hour GitHub App installation token
narrowed to one repo ([github-identity.md](github-identity.md)), and a box on the Claude plan has the plan's login mounted
read-write at `/claude-login`, where its shell can read it ([R:core.box-no-credentials]); the owner's own token never enters a box. A box sees only what the
launcher mounts: its workspace, engine home and out folder, never the secrets dir, the data dir or the Docker socket; a check
box gets only its snapshot and out folder.

## Exposure modes

How the owner reaches the board is one setting, `exposure` (`local`, `public`, `tailscale`, `cloudflare` (retired), or `gateway` on a
hosted instance). Every host change goes through the updater: the kernel only asks for a mode, and the updater renders Caddy's
config, cloudflared's, the firewall and the compose file (`core/src/updater/exposure.ts`). A new install takes `tailscale` on a
tailnet, else `public` with a public IPv4 of its own, else `local`. A later switch to `tailscale` on a host not on a tailnet joins
it with the vault secret `tailscale_authkey` when the vault holds one (through a root-only file, never argv), so it needs no shell on
the host; the owner sets that key on the Board (Settings, Board access, Tailnet key), which writes it to the vault and never shows it again. A switch interrupted in the middle is put back at the updater's next start.

| Mode | Front door | Open on the public interface |
|---|---|---|
| `public` | Caddy with a Let's Encrypt certificate for the host's public IPv4: the board on 443, the module door on 8447 only while a module door exists | tcp 22, 443, and 8447 while a module door exists |
| `tailscale` | Caddy at the host's tailnet name, with the `*.ts.net` certificate from tailscaled | tcp 22, udp 41641 |
| `cloudflare` (retired) | a host that already runs it keeps its Cloudflare tunnel (`cloudflared`) on the owner's domain (`domain`) until it switches to `tailscale` or `public`; no host newly takes it. The host opens nothing inbound. The board at `board.<domain>` and the sign-in at `signin.<domain>`, behind board sign-in (password and authenticator) with no Cloudflare Access in front, the same exposure as public mode; My apps at `apps.<domain>`, the module door at `door.<domain>` and every app's door at `<app>.<domain>`, through the gate | tcp 22 |
| `local` | none: an SSH tunnel to the board on 127.0.0.1:3121 | tcp 22 |
| `gateway` | a hosted instance ([ADR 0033](../adr/0033-hosted-on-core.md)): the platform's ingress routes the instance's host and the app hosts to the gate | none on a host: the cluster's ingress and network policy |

- **Firewall.** In an active `ufw` the updater opens 443 (public mode only), 8447 (only while a module door exists), the ports a
  migrated install kept and a module web service's port (only while its module is on). A marker per port records a rule the
  updater added, so leaving public mode removes exactly those rules and never an operator's own.
- **Caddy.** One container, its admin API off, HTTP/1.1 and HTTP/2 only. For every upstream it deletes `Forwarded`, the other
  `X-Forwarded-*` it doesn't set and `Tailscale-User-*`.
- **Public certificate.** Let's Encrypt over TLS-ALPN-01 on 443 (the HTTP challenge is off, so there is no listener on 80);
  `default_sni` names the IP for clients that send no SNI. An app door's name (`<app>.<ip-with-dashes>.sslip.io`) is ordered on
  demand, only for names the gate approves ([app-doors.md](app-doors.md)).
- **Cloudflare (retired).** Selecting it is refused with a message pointing to `tailscale` or `public`, by the updater (so a board save of it fails and is undone) and the installer alike; only a host already on it keeps its stored exposure (routes and restarts work, and the way out is a switch to `tailscale` or `public`, which removes the tunnel). An update to a release that no longer ships cloudflared is refused on such a host until it has switched ([updates](../operations/updates.md)). The tunnel's credentials are that secret; every hostname (`board`, `signin`,
  `apps`, `door` and `*` under the domain, plus any shared app's own host) goes to Caddy on the compose network, which sends the
  board and sign-in names to the kernel and everything else to the gate. The gate makes every proxied answer
  `Cache-Control: private` and drops `CDN-Cache-Control` and `Cloudflare-CDN-Cache-Control`: Cloudflare caches by file extension
  and ignores cookies.

## The AidenHQ MCP

The board's `/mcp` (bearer-only, never cookies) lets the owner's own Claude or Codex manage the instance.

- **Token type.** The kernel is the OAuth authorization server on the board origin: `/oauth2/{authorize,token,register,revoke}`,
  the consent page and `/.well-known/oauth-authorization-server` (clients register by dynamic registration or a client ID
  metadata document); the board serves `/mcp` and `/.well-known/oauth-protected-resource`. These addresses and the vendor
  callback paths are a frozen public contract ([public-contract](public-contract.md)). A token is bound to the board's `/mcp`
  audience and to an account. Disabling or resetting the account, or Revoke on the Accounts page, ends it.
- **Open routes.** The OAuth routes and the well-known paths are the exception to "every route needs a signed-in account": a
  client calls them before it has a token. Authorize and consent still require the sign-in; token, register and revoke are
  protocol endpoints.
- **Decide rule.** A card is decided by channel token, by a paired device, or by a signed-in account through the board (the one
  approvals UI: the board session on a card's Approve or Reject, one card or a batch, or the MCP token at `/mcp`), always
  against the digest the client read. `stale: true` on a reject clears a dead or duplicate card and never counts as the owner's
  veto.
- **App sessions.** `app_session` lets the owner's own Claude drive any app end to end as the owner: a token in
  `X-AidenHQ-App-Session` on the board's `/mcp/apps/<app>/…`, relayed to the gate, which checks it and signs the identity as for
  any visitor ([app-sessions.md](app-sessions.md)).

## Accounts and sign-in

Accounts use Better Auth inside the kernel, stored in Postgres (ADR 0011; `core/src/identity`).

- **Credentials.** Sign-in is a password and then an authenticator code (or a backup code); a user without a confirmed
  authenticator never holds a session. A session ends after 365 days without use; each use extends it (at most once a day) and re-sends the cookie, so an owner who keeps using the board never signs in again. After 10 failed sign-ins for one email within 15 minutes,
  further tries are refused unchecked.
- **Roles.** `owner` and `member`. A member signs in with a password and an authenticator.
- **Invites and resets.** An invite is a one-time link (72 hours; a new link for the same email kills older ones). A reset link
  is the same, for an existing account.
- **Credential changes end what the account holds.** A password reset, an authenticator reset (the owner's for a member, or
  `aidenhq reset <email>` for the owner) and an ordinary password change each end that account's other sessions, paired devices
  and MCP grants: every device pairs again and every MCP client signs in and consents again. A password
  change keeps the browser that made it signed in. Other accounts keep theirs.

### OIDC sign-in

`login: oidc` replaces the password and authenticator with one identity provider (`core/src/identity/oidc.ts`, `openid-client`).
`GET /auth/oidc/start` sends the browser to the provider (authorization code, PKCE S256, a state and nonce kept in a short-lived
`__Host-aidenhq-oidc` cookie); `GET /auth/oidc/callback` checks them and the ID token, then opens a session only when `iss` is exactly
`oidc_issuer` and `sub` is exactly `oidc_owner_subject`, otherwise 403 and no cookie. The owner's account is bound to that issuer and
subject (a Better Auth account row, provider `oidc:<issuer>`); another subject is never adopted. The provider did the multi-factor
step, so the account counts as enrolled; with `oidc_require_mfa` (on by default) the ID token must record it.
`oidc_redirect_uri` is either the instance's own callback or one shared relay host (a provider may refuse a wildcard
redirect, so a platform runs a single callback for every instance). The relay forwards `code` and `state` to the instance's own
`/auth/oidc/callback`; the instance completes the PKCE exchange itself with the same `redirect_uri`, so no token passes through the
relay. `state` is `base64url(JSON {origin, nonce, ts})` + `.` + `base64url(HMAC-SHA256(relay_key, <the first part>))`, where
`origin` is the instance's own origin, `ts` is epoch ms and `relay_key` is the instance's vault secret `relay_key`. The relay reads
`origin` (after checking the signature with that instance's key) to know where to forward; the instance accepts a returning state
only with a valid signature, its own origin, an age of at most ten minutes and the browser's matching attempt cookie.
The password, authenticator and enrolment routes are closed, and no other account signs in. The client secret is the vault secret
`oidc_client_secret`. Self-hosted instances keep `login: accounts` (the default).

## Shared apps: the gate

`core/modules/apps-platform/gate` is unprivileged: no Docker socket, and reach only to the apps' addresses. It reads its route table
from the kernel (`gateTable`, `core/src/modhost/gate.ts`; hosts, each enabled app's address, how people sign in) and asks the
kernel who a visitor is; its signing key is the vault's `identity/gate.pem`. Per request the gate:

1. Maps `Host` to an app (unknown host: 404). The upstream comes only from the kernel's route table (a PR preview's address from
   the preview records).
2. Signs the visitor in through its sign-in adapters (see App login modes) and resolves their role.
3. Strips every inbound `x-aidenhq-*`, `tailscale-*` and `cf-access-*` header, the Access token and cookie, and auth
   cookies, so one app cannot replay a visitor's identity at another.
4. Requires a same-origin `Origin` on writes and WebSocket upgrades (sibling app hosts are same-site).
5. Proxies with `X-AidenHQ-Identity`, a token it mints for this request and this app (Ed25519, 5 minutes;
   [app-identity.md](app-identity.md)), which the app verifies with the shared middleware and requires on every route
   but its health path. Streaming passes unbuffered.

Anything the gate cannot read or verify (keys, route table, sessions) refuses with a 503.

## Pull request previews

With `app_previews: true`, each open PR on a shared app's repo also runs as a preview at `pr-<n>.<share.host>`, with exactly the
app's access:

- The gate takes a preview's host only when its parent is a shared host; the visitor's role is the parent's (blocked stays
  blocked), and the identity token's `aud` is the preview's own name, so preview code can't replay a visitor's token at the live
  app. My apps doesn't list previews.
- On a host still in `cloudflare` mode the tunnel routes `*.<share.host>` of each shared app; that name needs a DNS record (and, with Cloudflare
  Access, a place in the app's Access application).
- A preview runs unreviewed code under its parent's host, so the gate makes every cookie an app sets host-only (drops its
  `Domain`): a preview can't toss cookies at the live app or any sibling, and a live app's cookies never reach its previews.

## App login modes

Each mode is a sign-in adapter in the gate ([app-identity.md](app-identity.md)); the setting `app_login` chooses one for the
instance.

- **`password` (default).** An AidenHQ account, handed over from the board's sign-in. Each app host gets its own host-only
  `__Host-` session cookie through a one-time handoff code bound to that host; there is no shared cookie. A host that also has an
  `aud` still needs Access: password mode adds sign-in and never removes Access.
- **`access`.** The Access token for the host's audience tag is required and verified against the team's JWKS (`access_team`:
  signature, issuer, audience, expiry). The identity provider is configured in Access by the organization's administrators,
  never in this code. Any email Access admits is a platform member unless its account is disabled.
- **`header-jwt`.** For a front door in front of the gate: a hosting service's identity-aware proxy that signs people in and
  forwards over the tailnet. The gate verifies the proxy's signed ES256 token in `app_identity.header` against
  `app_identity.issuer` and its JWKS (`jwks_url`): signature (the key must be an EC key, never RSA), issuer, the host's `aud`
  (required on every host), expiry, an email, and `auth_method` when configured (so a magic-link sign-in is refused where only
  SSO is meant). A missing or invalid token is a 401; a valid identity that is blocked is a 403; unreachable keys are a 503. The
  header is stripped before the app (HTTP and WebSocket), `/.auth` is a 404 (the front door does sign-in), and app cookies are
  always host-only (`Domain` removed), since sibling apps share a parent domain. The gate also listens on `app_front` (a private
  address and port: a tailnet's, or a private network's), so the server has zero public inbound ports; a tailnet or network
  policy should let only the front door reach that address and port.

The My apps host (setting `my_apps`) serves the catalog of apps the visitor is not blocked from, and each app's Access page. A
user invite link lands there to set a password.

## Test-user sign-in

An agent can see an AidenHQ app signed in, or prove a page-level flow end to end (the page's own JavaScript, its same-origin
feedback signal `POST /.aidenhq/ask` `{kind: "feedback"}`, the only kind it may send, and the real intake) without a person at a
sign-in screen. The caller is `app_page_canary` (one feedback submission), only on instances that name a test user.

1. **The setting.** `test_user: { email, apps }` names one non-owner account (e.g. `canary@aidenhq.test`, non-routable) and the
   shared apps it may reach. Unset, the canary is off: no session is minted and the test door serves nothing.
2. **The session.** Only an agent granted `app_page_canary`, on its own open task, gets one: 15 minutes, for one of those apps,
   as a member of that app, never an admin, never on the board. The kernel sets the **live-app mode**: `read` for every caller,
   and `test-write` only for `app_page_canary`'s own submission; a body asking for more is refused. It answers a one-time,
   single-use, host- and state-bound handoff code, and the session ends with the task.
3. **The test door** (`core/modules/apps-platform/gate/src/test-door.ts`, port 3132). The gate's test door is the one door the
   canary's headless browser reaches; only a peer in the canary network range is served (on Kubernetes, the chart's
   NetworkPolicy admits only the canary's browser pods). It serves nothing without a live test session: it redeems
   `/.auth/handoff?code=…&state=…` with the kernel once and sets a host-only `__Host-` cookie on `<app>.canary.localhost`. It
   never accepts the front-door identity header and never an anonymous request (401, no page), checks the cookie with the
   kernel on every request, and refuses every other host. The session's mode decides each request and upgrade: `read` serves
   `GET`/`HEAD` only (no other method, no WebSocket, no `POST /.aidenhq/ask`); `test-write` refuses `DELETE` and paths
   matching `delete|destroy|remove|purge|archive|cancel|refund|pay|checkout|billing|invite|send|transfer|publish|deploy`
   (a feedback or intake path may carry `send`). A refusal is 403 `blocked by live-app mode` and never reaches the app.
4. **The identity.** Each request is minted per request by the gate's own signer as the test user, `role: "member"`, for that
   one app (`idp: "test"`). The cookie is valid only on the test door's origin for the named app's host: not at the visitor
   door, not at the app's public URL, not for another app. An expired or revoked session is a 401.

Negative checks are part of the acceptance, not polish: no setting means the mint refuses and the door serves no page; an
unauthenticated browser gets 401; another app's host gets 403/404; an expired or revoked session gets 401; the public app URL
refuses the test cookie; a test account is not an admin and has no board access.

## Per-app roles

The gate enforces one thing: `blocked`. The app decides the rest from the identity token's `role`.

- **Core roles:** `blocked`, `member`, `admin`. An app may declare custom roles in its manifest entry.
- **Resolution** for a visitor: `admin` for the owner; else the app's assignment for that email; else the app's default; else
  `blocked`; a role that isn't well formed counts as `blocked`.
- **Default role.** A new app defaults to `blocked`.
- **Access page** (`/access?app=<name>` on the My apps host, also at `/.aidenhq/access` on the app host): plain forms where an
  app's admins set roles and the default, with the last 50 changes (who changed, who asked). Writes need the exact `Origin`.
- Data lives in Postgres (`core.app_roles`, `core.app_access`, `core.app_access_log`), keyed by app name.

## App manifest

An app's entry in its module's manifest (`apps:`, `core/sdk/src/manifest.ts`) may declare:

```yaml
roles:                 # custom roles
  - name: editor       # [a-z][a-z0-9-]{1,30}, not a core role
    meaning: Can edit roadmap items.   # one line, at most 120 characters
checks: { render: [/, /audit], agent: [/api/agent/x/schema] }   # post-deploy probe paths
```

It is validated strictly when the module loads.


## In-app requests and roles

An app's intake is one store (the apps platform's `requests` table) and one gate route, for every app the gate fronts (a shared
app or a door; never a preview). The app's own page posts `POST /.aidenhq/ask` on its own host, same origin; the gate attaches the
verified visitor and the kernel re-resolves the role (a blocked visitor is refused). Limits: 20 items an hour per person per
app and 50 open per app (feedback signals never count). Each item has a kind:

- **`ask`** (`{text}`, up to 4000 characters) and **`action`** (`{action, inputs}`: a name the app declares in its `actions`,
  with its declared inputs) go to the viewer's own thread: a child task of the app's durable task, one per viewer, so viewers
  never share conversation context. The message is a comment from the viewer with `external` authority: the loop renders it as
  another party's words, fenced. The owning agent answers with `app_request_reply`, which reaches only that request's viewer; the
  app reads it with `GET /.aidenhq/ask/<id>` (the visitor's own items only).
- **`access`** (`{kind: "access", text, context?}`): a request about the visitor's access, answered by the App builder through
  its `app-request` routine (event `app.request`). The App builder (or the app's owner) uses `app_requests`,
  `app_request_reply`, `app_roles` and `app_role_set`. The control is in code: `app_role_set` succeeds only for a request that
  belongs to that app, is still open, names the person and the role, and whose requester is an admin of that app at the moment
  of the change. Every change is logged with who asked, who changed it and old and new role. The owner can ask through the
  chief of staff (`app_request_from_owner`).
- **`feedback`** (`{kind: "feedback"}`, no text): the app's own intake got something. Signals join one open item per app (a
  count) until its owning agent lists it with `app_requests`; each signal is an `app.feedback` event that wakes the routine the
  app's module subscribes, which reads the new items through the app. A signal after the agent listed the item opens a new one.
  Only the app's owning agent sees and closes feedback; the App builder sees access requests only.

`/.aidenhq/requests` shows a person their own items and replies. Item text is untrusted data.

## What a shared app must do

- **Verify the identity token.** Every request carries `X-AidenHQ-Identity` ([app identity](app-identity.md)); the app
  uses the starter's `aidenhq-identity.mjs` unchanged and refuses anything without a valid token. `req.user` is
  `{ sub, email, name, role, kind }`; `sub` is a stable opaque id (`u_...` for people,
  `agent:<key>` for agents) to key per-user data on; `role` is `member`, `admin` or one of the app's own roles (an
  unknown role counts as no more than `member`). Agents arrive as `kind: agent`: `admin` through `app_api` by default (for that one method and path),
  `member` through `app_view`, or through `app_api` with `role: "member"` for a signed-in test-user request on a public
  route, under the same caller grant and access policy.

  ```js
  import { createServer } from "node:http";
  import { createIdentity } from "./aidenhq-identity.mjs";
  const { protect } = createIdentity();
  const server = createServer(protect((req, res) => { /* req.user */ }, { health: "/api/health" }));
  server.on("upgrade", protect((req, socket, head) => { /* WebSocket, checked once here */ }, { health: "/api/health" }));
  ```

- **Admin screens:** link to `/.aidenhq/access` (the app's Access page); the app's own settings are its own screen,
  shown to `admin`.
- **Asking the app's agent:** the starter's `src/lib/agent.ts` (`ask(text)`, `act(name, inputs)`, `reply(id)`,
  `feedback()`) posts `/.aidenhq/ask` from the app's own page; the flow is in
  [In-app requests and roles](#in-app-requests-and-roles).
- **Post-deploy checks:** every deploy (and `app_rollback`, and `app_check` on demand) runs light probes after health:
  `render` loads a web app's `/` in a headless browser and fails on a CSP block, a failed stylesheet or script, a console
  error or no stylesheet applied; `agent` GETs `<first api path>/schema` on an app with `api:` and expects 200 with JSON.
  A failure rolls the deploy back. `checks: { render: [/, /audit], agent: [/api/agent/x/schema] }` in the app's manifest entry
  sets the paths (declared paths are strict; `[]` turns a kind off).
- **Post-deploy watch:** a healthy auto-deploy that starts failing within 30 minutes, with app-side evidence (a container
  exited or restarting, or health answering an HTTP error; a probe with no answer never counts) on 3 consecutive probes
  over at least 5 minutes, is rolled back once to the previous good deploy (code only, as `app_rollback`) and raised as a
  `rolled_back` incident that stays open until a healthy deploy. Stateful apps, and a commit whose message carries a
  `No-Auto-Rollback: <reason>` trailer (a security fix), are only raised. Data apps stay safe to roll back because their
  migrations only add (expand now, contract in a later release).

## Security notes

- Header spoofing: the gate strips every inbound identity header (a forged `X-AidenHQ-Identity` included), and apps
  refuse any request without a valid token, so a process on the host or a Docker network that reaches an app port
  directly gets nothing; the deploy's identity check ([app-identity.md](app-identity.md)) keeps an app that doesn't from being routed.
- App JavaScript runs on the app's origin and can file a request as the signed-in admin. This is accepted: requests are
  limited to what that admin could ask, authorize changes only while open, and are logged.
- Email squatting: only the owner's invites create accounts, and an Access policy must verify email.
