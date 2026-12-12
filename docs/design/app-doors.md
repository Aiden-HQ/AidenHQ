# App doors: opening agent-built apps without Tailscale

Companion to [access.md](access.md) and [app-identity.md](app-identity.md). The owner opens an agent-built app through the gate, which signs the owner's identity, on a door chosen by the
install's exposure:

| `settings.exposure` | Door | App URL | Where the owner signs in |
|---|---|---|---|
| `local` (Mac/Lima, SSH tunnel) | the gate on the host's loopback, plain http | `http://<app>.localhost:3130` | the board |
| `local` with a LAN board | Caddy on the host's LAN address, port 3130, to the gate, plain http | `http://<app>.<lan-ip-with-dashes>.sslip.io:3130` | the board |
| `tailscale` | Caddy on the host's tailnet address, port 3130, to the gate, plain http (the tailnet carries it encrypted) | `http://<app>.<tailnet-ip-with-dashes>.sslip.io:3130` | the board |
| `public` (Caddy on the IP) | Caddy to the gate | `https://<app>.<ip-with-dashes>.sslip.io` | the board |
| `cloudflare` (retired; a host still on it) | the tunnel's `*.<domain>` rule to the gate | `https://<app>.<domain>` | the board |
| a shared app (`share.host`) | the gate's shared host, behind the exposure's front door | `https://<share.host>` | per `app_login` (the board's account, Cloudflare Access or a front door's identity header) |

Every door is one gate that tells apps apart by name: each app has a host name of its own in every mode, never a shared origin.
The gate's own cookies follow the door's scheme: `__Host-` names (Secure) on https, the same names without the prefix on a
plain-http door. An app's link shows once the apps platform's health look saw its door answer (the gate's sign-in redirect, or a
front door's challenge) from the server, through DNS and the proxy; until then the app's row says why not. A client whose
resolver refuses public names that point at private addresses (DNS-rebind protection) can't resolve the LAN and tailnet names.

The owner's own Claude doesn't use a door: it drives any app through an app session on the board's origin, in every mode
([app-sessions.md](app-sessions.md)). A door serves every exposed app (`expose: true`, a port, no `share.host`) and only
to the owner. The module door (below) serves a module's own service the same way in
every mode, tailscale included. Other people get an app only by sharing it (`share.host`). Previews have no door. Names that are the instance's own hosts (`board`, `signin`,
`apps`, `door`) get no door.

## How it works

**Doors come from the route table.** The kernel's route table (`gateTable`, `core/src/modhost/gate.ts`) lists each exposed app's
door, and the gate (`core/modules/apps-platform/gate`) serves it. The door's origin template comes from the exposure
(`appOriginOf`, `core/src/updater/compose.ts`). The gate maps a host to its app by name; a name that isn't in the table is 404.

**No sign-in on a door host.** The owner signs in on the board (password and TOTP, or the identity provider). A door has no
my-apps host and no sign-in pages: `/.auth/*` on a door host serves only the handoff and sign-out. An app host without a
session redirects to the board's handoff (`to=<app origin>&state=<nonce>&next=<path>`; the gate sets the state nonce in the
app host's own cookie first). The board signs the owner in if needed, then, for the owner and a `to` that is exactly a
door origin, mints a one-time code (single use, bound to that host, the state and the board session) and redirects to
`<app origin>/.auth/handoff?code=...&state=...&next=...`. The gate redeems it from the kernel and sets the app host's own
cookie. Signing out on the board ends every app host session it handed out.

**Public certificates.** In `public` mode the Caddyfile (`core/src/updater/caddy.ts`) has a wildcard site for the door base
(`*.<ip-with-dashes>.sslip.io`) with `on_demand` TLS and `disable_http_challenge` (TLS-ALPN-01 on 443; port 80 stays closed),
and a global `on_demand_tls { ask http://gate:3130/.aidenhq/door-ask }`. The gate answers 200 only for a name in its table, so a
stranger can't make Caddy order certificates for arbitrary names. A certificate is ordered at the first handshake for that name.

**The app's link.** The apps platform shows an app's `url` once its health look saw the door answer; otherwise the reason it
is not published. The board's Apps tab and panel links show the `url` or the reason, never a dead link.

## The module door

A module service that declares `share: true` (official modules only; Primer's server) is the module door, one per install,
served by the same gate as the app doors. The updater derives the door's origin from the exposure (`doorOriginOf`,
`core/src/updater/compose.ts`): `http://localhost:3130` (local; none on a LAN board), `https://<ip>:8447` (public),
`https://<tailnet name>:8447` (tailscale), `https://door.<domain>` (cloudflare, already a tunnel route). It hands the origin to the
kernel (`AIDENHQ_DOOR_ORIGIN`) and to the service (`${settings.door_url}`, Primer's `AIDENHQ_APP_URL`; on a LAN board, which has no door, the board's own origin: Primer starts and the agents'
connector works, but its document links don't open there). 8447 exists only while a door does: the kernel's host push carries `module_door` (the gate's own
predicate, `doorService`, on the settings as of that revision), and only then does Caddy get the 8447 site, compose publish 8447 and ufw
open it in public mode; the gate joins the module networks to reach the service by its derived name.
At the board's own host name (public, tailscale, local) the gate adds the board's origin to the door's `frame-ancestors` and drops
X-Frame-Options (`framedBy`), and the Board's page lets itself frame its own host name on any port (`frame-src`, `pageCsp`), so an
app's Studio shows its plan inside the board; `door.<domain>` (cloudflare) is another host name and is not framed.
The kernel's route table (`gateTable`) adds the door host (`door: true`, the owner only, its own gate session cookie) while the
service's `when` holds; an agent app of the module's name is dropped from the table.

**A shared host name.** The door is the board's host name on another port, and cookies ignore
ports, so:

- An app host's session is the gate's own cookie, `__Host-aidenhq-gate.session`, never Better Auth's name (the gate sends
  it to the kernel under that name). Opening the door never overwrites the board's session, and the board's
  session cookie, which the browser also sends to 8447, is never read there: the door signs in through its handoff.
- The gate strips every `aidenhq-` cookie (the board's, its own) and Better Auth's before the service, and no service may set one.
- A handed-off session counts only through the gate for the host it was redeemed on; the board refuses it.
- Only first-party module services take this door (a module declares `share`; agent-built apps never do), as the host's
  `tailscale serve` already serves Grafana. Primer frames agent-written HTML in sandboxed iframes without
  `allow-same-origin` (an opaque origin) and serves it with a CSP of `connect-src 'none'`, `form-action 'none'` and
  `frame-src 'none'`. A page opened on its own runs its script on the door's origin: it can't fetch, post or frame, but it
  can navigate the tab and, being same-site with the board, set or flood cookies on the host name (a
  forced sign-out at worst: every session cookie is HttpOnly, and admin writes need their CSRF token and exact Origin).
- An agent app is never an app door under the module door's service name (the gate refuses that door name), so no agent
  app gets a token whose audience is that service.

## The sign-in name

Slack and HubSpot refuse an IP address as an OAuth redirect host, so on a public install their sign-ins (`named_host: true`)
can't return to `https://<ip>/<callback>`. They return to one more sslip.io name instead, `0-signin.<ip-with-dashes>.sslip.io`
(`signinOrigin`, `core/src/modhost/route.ts`; the label starts with a digit, so no app name can take it). It is the one
exception to "the board stays on the bare IP". Its Caddy site (`core/src/updater/caddy.ts`) orders its certificate once like the
IP's (TLS-ALPN-01), not on demand. The state is minted when the owner's board session presses Connect, single use, held with its
PKCE verifier and the exact redirect: a stranger's page can't send a code for a state it never got, and a code without its
verifier (and HubSpot's client secret) exchanges for nothing. Tailscale and cloudflare boards get their own origin back
unchanged, and local installs stay on loopback.

## Security

- **Every app request carries a gate-signed identity.** Doors only add hosts to the gate; it mints the token as for a
  shared app. A door app never gets `AIDENHQ_ANONYMOUS`, so the deploy's identity check still requires it to refuse a
  token-less request.
- **Owner only, explicitly.** The gate refuses any other account on a door host (403) whatever role the app gives users, so
  no default role can open it to users.
- **No shared cookie.** Each app host gets its own host-only `__Host-` session cookie through the one-time handoff. The
  gate drops `Domain` from an app's `Set-Cookie` on a door host (`hostOnly`), so no app can set a cookie for a sibling or the base.
- **Cookies ignore ports.** On plain-http `*.localhost` any local listener on an app's host name can be sent its cookie,
  so isolation never rests on the host name alone: the gate never forwards its session cookie to an app and drops any app
  `Set-Cookie` naming it; the kernel accepts a handed-off session only from the gate's session lookup for the exact host
  it was redeemed on, never on the board; and an app's own loopback port takes no session at all,
  only the gate's signed identity.
- **Local: no shared origin.** `<app>.localhost` is its own site. The board stays on `127.0.0.1`, a
  different cookie jar; no app door host is bare `localhost` or an IP (the module door is, for first-party module
  services only: see The module door). On a plain-http door the gate's cookies keep the same names without the `__Host-`
  prefix and are still host-only, `HttpOnly` and named apart from every board cookie.
- **Public: same-site strangers.** sslip.io is not on the Public Suffix List, so every `*.sslip.io` page in the world is
  same-site with ours. Cookies are `__Host-` (a stranger can't set them with `Domain=sslip.io`) and host-only; app
  `Set-Cookie` loses any `Domain`; writes and upgrades need the exact Origin (scheme, host and port), which a sibling
  can't send; reads are guarded by CORS. The board stays on the bare IP, never on sslip.io (the sign-in name only redirects to it).
- **Public: trusting sslip.io's DNS.** Whoever answers for `sslip.io` can point an app host elsewhere and get a
  certificate for it. No password or TOTP code is ever typed on an sslip.io host: sign-in happens only on the board
  at the bare IP, and an app host gets identity only through the one-time handoff. A hijacked app host can show
  no credible sign-in form of ours and gets at most one app host's session, never the board or
  another app.
  The sign-in name carries a vendor's code and state through it: a hijacked name could keep them and break that one sign-in,
  but the code is useless without the board's PKCE verifier (and HubSpot's client secret), and it gets no cookie or session.
- **Certificates.** On demand, only for names the gate approves; TLS-ALPN-01 only; the board's IP site is unchanged.

## Not supported

A Caddy-served own domain, non-admin access through a door, previews on a door, more than one module door.
