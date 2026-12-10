# App doors: opening agent-built apps without Tailscale

Companion to [access.md](access.md) and [app-identity.md](app-identity.md). On an install without Tailscale's apps node,
the owner opens an agent-built app through the gate, which signs the owner's identity, on a door chosen by the
install's exposure:

| `settings.exposure` | Door | App URL | Where the owner signs in |
|---|---|---|---|
| `local` (Mac/Lima, SSH tunnel) | the gate on the host's loopback, plain http | `http://<app>.localhost:3130` | the board |
| `local` with a LAN board | Caddy on the host's LAN address, port 3130, to the gate, plain http | `http://<app>.<lan-ip-with-dashes>.sslip.io:3130` | the board |
| `tailscale` | Caddy on the host's tailnet address, port 3130, to the gate, plain http (the tailnet carries it encrypted) | `http://<app>.<tailnet-ip-with-dashes>.sslip.io:3130` | the board |
| `public` (Caddy on the IP) | Caddy to the gate | `https://<app>.<ip-with-dashes>.sslip.io` | the board |
| `cloudflare` (setup's `--domain`) | the tunnel's `*.<domain>` rule to the gate | `https://<app>.<domain>` | the board |
| a shared app (`share.host`, with `settings.edge`) | the edge (Cloudflare tunnel or header-jwt front door) | `https://<share.host>` | `edge.my_apps.host` |

Every door is one gate that tells apps apart by name: each app has a host name of its own in every mode, never a shared origin.
The gate's own cookies follow the door's scheme: `__Host-` names (Secure) on https, the same names without the prefix on a
plain-http door. An app's link shows once the apps platform's health look saw its door answer (the gate's sign-in redirect, or a
front door's challenge) from the server, through DNS and the proxy; until then the app's row says why not. A client whose
resolver refuses public names that point at private addresses (DNS-rebind protection) can't resolve the LAN and tailnet names.

The owner's own Claude doesn't use a door: it drives any app through an app session on the board's origin, in every mode
([app-sessions.md](app-sessions.md)). A door serves every exposed app (`expose: true`, a port, no `share.host`; `exposes()` in apps-mcp `tailnet.ts`) and only
to AidenHQ admins (the owner and admins they made). The module door (below) serves a module's own service the same way in
every mode, tailscale included. Other people get an app only by sharing it (`share.host` under
`settings.edge`). Previews have no door. Names that are the instance's own hosts (`board`, `signin`,
`apps`, `door`) get no door.

## How it works

**The apps node's login.** In `tailscale` mode compile always runs the apps node (`apps-edge`); with no key in the vault it is
composed without `TS_AUTHKEY`, so it starts logged out and keeps `/state` once signed in. The node is a door, and apps
take anonymous tailnet callers (`AIDENHQ_ANONYMOUS`), only once `tailscale status --json` says `Running` (apps-mcp
`refreshNode`, each tick); until then apps require a signed identity and the row says it waits for the sign-in. When an
exposed app is served and the node says `NeedsLogin`, apps-mcp sends the owner one generic `decision` notice
(`dedupe_key` `apps-edge:login`, role `kernel.owner-notice`), with no link: the login link is a bearer secret (whoever
opens it can put the node on their own tailnet). The link is on the board's Apps page only, from apps-mcp's internal-token
`/internal/apps-node`. When the state changes, the reconcile tick deploys each exposed app again at its running commit
(its anonymous setting is baked in at deploy), so no hand step follows the approval.

**One origin rule.** `config/gate.json` has `origin: { scheme, port }` (absent: `https`, default port). The gate's
`sameOrigin`, `exactOrigin`, redirects and sign-out, the kernel's handoff target check and apps-mcp's app URL all build
origins from it.

**Door hosts are dynamic.** Doors follow the apps apps-mcp serves, not the compile, so they aren't compiled per app.
`gate.json` has `doors: { base, file, signin }` (`base`: `localhost` or `<ip-with-dashes>.sslip.io`; `signin`: the admin
listener's URL). apps-mcp (`src/doors.ts`) writes the file (`doors.json` beside its previews file in `data/previews`,
`{ "<app>": <port> }`) from the exposed apps it serves, once healthy. The gate maps `<app>.<base>` to that port: the name
must be in the file, the port must not be a platform port (apps-mcp `RESERVED`) or below 1024. Anything else is 404.
The kernel checks a door origin by its shape (`doorHost`); whether the app runs is the gate's to check.

**No sign-in on a door host.** The owner signs in on the kernel's admin listener (password and TOTP). A door has no
my-apps host and no sign-in pages: `/.auth/*` on a door host serves only the handoff and sign-out. An app host without a
session redirects to the admin listener's `/auth/handoff?to=<app origin>&state=<nonce>&next=<path>` (the gate sets the
state nonce in the app host's own cookie first). The admin listener signs the owner in if needed, then, for a ready
admin and a `to` that is exactly a door origin (`<name>.<base>` with the door's scheme and port, from `gate.json`), mints
the one-time code the gate already redeems (60 s, single use, bound to that host, the state and the admin listener's
session) and redirects to `<app origin>/.auth/handoff?code=...&state=...&next=...`. The gate redeems it on the kernel's
3129 and sets the app host's own `__Host-` cookie. Signing out on the admin listener ends every app host session it
handed out.

**Compile (`scripts/edge.ts`, `doorConfig`).** With no `settings.edge` and exposure `local` or `public`, compile emits
the gate (`login: password`, `hosts: {}`, the `doors` block, `origin` for local) instead of nothing. The gate mounts
`data/previews` read-only. In `public` mode the Caddyfile (`scripts/front-door.ts`) gains a wildcard site for the door
base: `tls { on_demand; issuer acme { disable_http_challenge } }` (TLS-ALPN-01 on 443; port 80 stays closed),
`reverse_proxy 127.0.0.1:3130`, and a global `on_demand_tls { ask http://127.0.0.1:3130/.aidenhq/door-ask }`. The gate
answers 200 only for a name in the doors file, so a stranger can't make Caddy order certificates for arbitrary names. A
certificate is ordered at the first handshake for that name.

**apps-mcp.** The status row's `url` is the door's URL when the door serves the app and works; otherwise no URL and
`unpublished: "<reason>"`. Local: the door works once the gate config has doors and the app is in the file. Public:
apps-mcp completes a TLS handshake to the IP with the app's name as SNI, verified against Node's roots, before it shows
the URL (on the deploy, every few minutes while it fails, hourly once it works); that handshake is also what makes Caddy
order the certificate. Failing, the reason says the sslip.io certificate wait can take days (sslip.io names share one
Let's Encrypt limit) and to ask Aiden for an own domain or Tailscale.

**Board.** The Apps tab and panel links show `url` or the reason, never a dead link. For a local door the board checks
that this browser keeps a Secure cookie on plain http (`keepsSecureCookies`, `services/board/web/src/util.ts`); where it
doesn't (Safari), the row says apps open in Chrome or Firefox on this Mac, with a Copy link button instead of Open
(owner's choice).

**Aiden.** When an app is unpublished with a reason, Aiden offers the two lasting doors: Tailscale (exposure `tailscale`
with the apps node key) or the owner's own domain: `sudo ops/setup.sh --unattended --exposure cloudflare --domain <domain>`
(access.md, Cloudflare). A domain served by Caddy itself is not built.

**Install (`ops/setup.sh`).** The SSH tunnel line forwards the gate too, on the same port, because the port is part of the
origin: `ssh -N -L 3121:... -L 3120:... -L 3130:127.0.0.1:3130 <host>`.

## The module door

One predicate decides whether 8447 exists: `hasFrontDoor` (`scripts/edge.ts`), true when gate.json has a `door: true` host on that port.
Compile uses it for Caddy's 8447 site and writes it as `config/module-door` (`open` or `closed`, rewritten only when it changes).
The root-owned public firewall reads that file (`DOOR_FILE` in `/etc/default/aidenhq-public-fw`), and also opens 8447 when the
checkout's Caddyfile still has its 8447 site: a rollback to a generation from before the flag restores that site but writes no flag,
and the door it serves must stay reachable. `aidenhq-public-fw.path` runs the firewall again when the flag changes
(`aidenhq-public-fw.service` is `RemainAfterExit`, so a plain start would do nothing); apply's `host-serve.ts` reads the flag for
`tailscale serve`. Remove the last module that shares with no host and 8447
closes in all three at the next apply (the firewall unit and its path unit are root-owned and installed only by `ops/vm/setup.sh`, so
an existing public host gets them when the installer is rerun, as every upgrade does, or `sudo bash ops/vm/setup.sh`: until then the
installed firewall keeps 8447 open and apply prints a notice). An active host `ufw` is the exception: it keeps 8447 allowed (nothing listens there without a door).

A module service that declares `share` with no host (`services.run.<svc>.share`; the self-hosted Primer, whose
`primer_host` is empty unless the owner shares it under `edge`) opens for AidenHQ admins at the board's own host name on
port 8447: `https://<tailnet name>:8447` (tailscale), `https://<ip>:8447` (public), on a local install the gate's own port
the SSH tunnel already forwards, `http://localhost:3130`, and in `cloudflare` its own name, `https://door.<domain>` (no 8447). A
retained `edge` keeps it when `app_login` is `password` (a door signs in on the admin listener). At the board's host name (not
`door.<domain>`), compile gives it `frame`: the board's origin, which the gate adds to every answer's `frame-ancestors` (beside the
page's own; one that says `'none'` stays shut) and drops X-Frame-Options, so an app's Studio shows its plan inside the board; the
board's page may frame its own host name on any port (`frame-src`). One mechanism, the gate, behind each mode's existing front door:

| Mode | Front door for 8447 |
|---|---|
| `tailscale` | the host's `tailscale serve --https=8447` to the gate (apply, `scripts/host-serve.ts door`, while `config/module-door` says `open`; `prune` turns it off when it says `closed`) |
| `public` | Caddy's site `https://<ip>:8447` to the gate (the IP certificate the board's site has); the firewall opens tcp 8447; both only while `config/module-door` says `open` |
| `local` | the SSH tunnel's `-L 3130:127.0.0.1:3130` (unchanged; the door is `localhost:3130`, beside the `<app>.localhost:3130` app doors) |
| `cloudflare` | the tunnel's exact rule for `door.<domain>` to the gate |

Compile (`scripts/edge.ts`, `doorConfig`) writes the gate a `hosts` entry for the board's host name with `door: true` and
its own `origin` (scheme, host and port), and `signin` (the admin listener). The gate treats it as a door: admins only,
sign-in through the admin listener's handoff, its exact origin for writes and upgrades. The kernel's handoff accepts that
exact origin (`doorHost`, `moduleDoors` from gate.json) and lists it in the admin pages' `form-action`. The service gets the
address as `AIDENHQ_APP_URL` (with `edge` and a host, `https://<host>` instead), which the self-hosted Primer uses for its
links. One module door per install: a second module sharing with no host fails compile. With `edge` and `app_login`
`access` or `header-jwt` and no host the service has no address and says so when it starts. A LAN VM's board in `local` exposure (not on loopback) gets no door.

**In the core (`core/`).** A module service that declares `share: true` (official modules only; Primer's server) is the module door,
one per install, served by the same gate as the app doors. The updater derives the door's origin from the exposure
(`doorOriginOf`, `compose.ts`): `http://localhost:3130` (local; none on a LAN board), `https://<ip>:8447` (public),
`https://<tailnet name>:8447` (tailscale), `https://door.<domain>` (cloudflare, already a tunnel route). It hands the origin to the
kernel (`AIDENHQ_DOOR_ORIGIN`) and to the service (`${settings.door_url}`, Primer's `AIDENHQ_APP_URL`; on a LAN board, which has no door, the board's own origin: Primer starts and the agents'
connector works, but its document links don't open there; legacy's Primer did not start at all on a LAN board). 8447 exists only while a door does: the kernel's host push carries `module_door` (the gate's own
predicate, `doorService`, on the settings as of that revision), and only then does Caddy get the 8447 site, compose publish 8447 and ufw
open it in public mode; the gate joins the module networks to reach the service by its derived name.
At the board's own host name (public, tailscale, local) the gate adds the board's origin to the door's `frame-ancestors` and drops
X-Frame-Options (`framedBy`), and the Board's page lets itself frame its own host name on any port (`frame-src`, `pageCsp`), so an
app's Studio shows its plan inside the board; `door.<domain>` (cloudflare) is another host name and is not framed.
The kernel's route table (`gateTable`) adds the door host (`door: true`, the owner only, its own gate session cookie) while the
service's `when` holds; an agent app of the module's name is dropped from the table. Legacy's shared host for Primer
(`primer_host`, with `edge`: people beyond the admins, signing in through the app's roles) is not ported: the setting is removed
from the core manifest.

**A shared host name.** The door is the board's and the admin listener's host name on another port, and cookies ignore
ports, so:

- An app host's session is the gate's own cookie, `__Host-aidenhq-gate.session`, never Better Auth's name (the gate sends
  it to the kernel under that name). Opening the door never overwrites the admin listener's session, and the admin
  listener's session cookie, which the browser also sends to 8447, is never read there: the door signs in through its handoff.
- The gate strips every `aidenhq-` cookie (the board's, its own) and Better Auth's before the service, and no service may set one.
- A handed-off session counts only through the gate for the host it was redeemed on; the admin listener and the board
  refuse it (unchanged).
- Only first-party module services take this door (a module declares `share`; agent-built apps never do), as the host's
  `tailscale serve` already serves Grafana. Primer frames agent-written HTML in sandboxed iframes without
  `allow-same-origin` (an opaque origin) and serves it with a CSP of `connect-src 'none'`, `form-action 'none'` and
  `frame-src 'none'`. A page opened on its own runs its script on the door's origin: it can't fetch, post or frame, but it
  can navigate the tab and, being same-site with the board and admin listener, set or flood cookies on the host name (a
  forced sign-out at worst: every session cookie is HttpOnly, and admin writes need their CSRF token and exact Origin).
- An agent app is never an app door under the module door's service name (the gate refuses that door name), so no agent
  app gets a token whose audience is that service.

## The sign-in name

Slack and HubSpot refuse an IP address as an OAuth redirect host, so on a public install their sign-ins (`named_host: true`)
can't return to `https://<ip>/<callback>`. They return to one more sslip.io name instead, `0-signin.<ip-with-dashes>.sslip.io`
(`signinOrigin`, `kernel/sdk/src/vendor/signin-host.ts`; the label starts with a digit, so no app name can take it). It is the
one exception to "the board stays on the bare IP", and it is narrow:

- **Caddy only, no upstream.** Its site answers each named_host sign-in's exact callback path (from compile's `board.signins`)
  with a 302 to the same path and query on `https://<ip>`, and 404 to everything else. Nothing behind it can set or read a
  cookie, open a session or serve a page. Its certificate is ordered once like the IP's (TLS-ALPN-01), not on demand.
- **The board checks it, on its own origin.** The browser follows the redirect to the board's usual callback, which hands
  the code and state to the module's proxy as before. The state is minted by the proxy when an admin's board session presses
  Connect, single use, ten minutes, held with its PKCE verifier and the exact redirect: a stranger's page can't send a code
  for a state it never got, and a code without its verifier (and HubSpot's client secret) exchanges for nothing.
- **Who knows it.** The board's resolver (`signin-route.ts`), the Slack app's redirect list (slack-live) and both proxies'
  allowed redirect (`boardUrl`) all derive it from `BOARD_LAN_URL` through that one function; tailscale and cloudflare boards
  get their own origin back unchanged, and local installs stay on loopback.
- **Per client, not per sign-in.** A hand-made client keeps the redirect it last landed with, so the board remembers it for the
  app that proved it: a `client_id` Connect, the app of the workspace it reconnects (the proxy reports each workspace's
  `client_id`), or — for an untargeted Connect — the primary workspace's app, so an ordinary Connect and "Change access" on
  the primary are one memory. A second Slack workspace with its own app is a new client whenever it hasn't landed, so it
  starts on the callback and its paste way still works, instead of inheriting another workspace's sign-in name (which that
  app's redirect list need not hold). An app that lists loopback beside the callback (`also_loopback: true`, Slack's) keeps
  the paste way after it has landed on the name: the landing is not proof its list stops there, which is how a tunnel or a
  paste still connects it. An untargeted Connect keys on the app the proxy would sign it in with (`signin_status.client_id`,
  Slack's configured client), so after a settings change it reads the new app's memory, not the old grant's.

## Security

- **Every app request carries a gate-signed identity.** Doors only add hosts to the gate; it mints the token as for a
  shared app. `anonymousCallers` and `config/apps-node` are untouched: a door app never gets `AIDENHQ_ANONYMOUS`, so
  apps-mcp's identity probe still requires it to refuse a token-less request.
- **Admins only, explicitly.** The gate refuses a non-admin account on a door host (403) whatever accounts.json says, so
  an app manifest's `default_role` can't open it to users. Door apps have no Access page, requests or notify (404).
- **No shared cookie.** Each app host gets its own host-only `__Host-` session cookie through the one-time handoff. The
  gate drops `Domain` from an app's `Set-Cookie` on a door host (`hostOnly`), so no app can set a cookie for a sibling or the base.
- **Cookies ignore ports.** On plain-http `*.localhost` any local listener on an app's host name can be sent its cookie,
  so isolation never rests on the host name alone: the gate never forwards its session cookie to an app and drops any app
  `Set-Cookie` naming it; the kernel accepts a handed-off session only from the gate's session lookup for the exact host
  it was redeemed on, never on the admin listener or the board; and an app's own loopback port takes no session at all,
  only the gate's signed identity.
- **Local: no shared origin.** `<app>.localhost` is its own site. The board and admin listener stay on `127.0.0.1`, a
  different cookie jar; no app door host is bare `localhost` or an IP (the module door is, for first-party module
  services only: see The module door). Chromium and Firefox keep `__Host-` + Secure cookies
  on `http://a.localhost:<port>`, don't send them to `b.localhost`, and refuse a `Domain=localhost` cookie. WebKit keeps
  no Secure cookie on http and accepts `Domain=localhost`, so Safari is refused up front (board check above). There is
  no non-Secure fallback. The admin pages' CSP `form-action` lists the door origins (`http://*.localhost:3130`), because
  Chromium applies it to the redirect chain after the TOTP post.
- **Public: same-site strangers.** sslip.io is not on the Public Suffix List, so every `*.sslip.io` page in the world is
  same-site with ours. Cookies are `__Host-` (a stranger can't set them with `Domain=sslip.io`) and host-only; app
  `Set-Cookie` loses any `Domain`; writes and upgrades need the exact Origin (scheme, host and port), which a sibling
  can't send; reads are guarded by CORS. The board and admin listener stay on the bare IP, never on sslip.io (the sign-in name only redirects to it).
- **Public: trusting sslip.io's DNS.** Whoever answers for `sslip.io` can point an app host elsewhere and get a
  certificate for it. No password or TOTP code is ever typed on an sslip.io host: sign-in happens only on the admin
  listener at the bare IP, and an app host gets identity only through the one-time handoff. A hijacked app host can show
  no credible sign-in form of ours and gets at most one app host's session, never the board, the admin listener or
  another app.
  The sign-in name carries a vendor's code and state through it: a hijacked name could keep them and break that one sign-in,
  but the code is useless without the proxy's PKCE verifier (and HubSpot's client secret), and it gets no cookie or session.
- **Certificates.** On demand, only for names the gate approves; TLS-ALPN-01 only; the board's IP site is unchanged.
- `scripts/verify-security.sh` checks that every door host refuses a request without a session and a door app's port
  refuses a token-less request.

## Not supported

A Caddy-served own domain, non-admin access through a door, previews on a door, Safari on a local install, more than one
module door, the module door under `edge` (give the service a host there).
