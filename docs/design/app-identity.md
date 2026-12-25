# App identity: one signed token, pluggable sign-in

Whoever signs a visitor in, a shared app sees one short-lived signed token, verified by a tiny shared middleware with a
public key. Nothing an app holds can mint identity. Companion to [access.md](access.md).

## The token

A JWT (compact JWS), EdDSA (Ed25519) via `node:crypto`, sent to the app in `X-AidenHQ-Identity`. Claims:

| claim | value |
|---|---|
| `iss` | `aidenhq-gate` (people) or `aidenhq-apps` (agents) |
| `aud` | the app's name (registry `name`) |
| `sub` | a stable opaque id: people `u_` + 22 chars of base64url(sha256(`aidenhq-user:` + lowercased verified email), `subOf` in `core/sdk/src/person-id.ts`, copied into the gate and the Primer image); agents `agent:<key>` |
| `kind` | `person` or `agent` |
| `email`, `name` | display and contact (agents: no email; `name` is the agent key) |
| `role` | the gate's resolved role on this app (people); `admin` (`app_api`, default) or `member` (`app_view`, or `app_api` with `role: "member"`) for agents |
| `idp` | `access`, `password`, `header-jwt` (people), `aidenhq-apps` (agents) |
| `iat`, `exp` | `exp = iat + 300` |
| `methods`, `path` | agents only: what the token may do (below) |

The JWS header is `{alg: "EdDSA", kid, typ: "JWT"}`. Minted per request: browsers never see it (the gate adds it on the
way to the app), and the app sees each one at most five minutes.

`sub` comes from the verified email, not an account row, so it is the same under every identity provider and stays the
same when an Access-admitted person later gets an account. It is opaque so apps key data on it rather than the email.
It is deterministic, not private; an email change or reassignment makes or inherits a `sub`, and moving to account ids
would mean migrating apps' stored `sub`s.

## Identity providers (the gate's adapters)

`core/modules/apps-platform/gate/src/gate.ts` has one adapter per sign-in method:
`authenticate(req, cfg, host, aud) → { email, idp } | null | { status, msg }`, with an email the provider verified.

- `access`: the Cloudflare Access JWT for the host's audience tag (RS256, team JWKS).
- `header-jwt`: a front door's signed identity header (`cfg.identity`: header, issuer, JWKS, optional `auth_method`), see [access.md](access.md).
- `password`: the board's Better Auth session, which the gate asks the kernel about (`core/src/modhost/gate.ts`).

The gate's `login` setting (`app_login`: `access`, `password`, `header-jwt`) and
the host's `aud` decide which adapters run, and all of them must pass: a `password` host with an `aud` still needs Access
(checked before `/.auth` routing), then the session. When both run, Access only admits and the password session
identifies; the two emails may differ. The gate then asks the kernel for the email's account and role, refuses
`blocked`, and mints. A new method is one more adapter object, a `settings.app_login` value and its place in
the gate's authorisation; the token, the middleware and the apps don't change. The provider's own token (the Access JWT and cookie,
Better Auth cookies) never reaches an app: the gate strips `cf-access-*`, `x-aidenhq-*`, `tailscale-*` and auth cookies inbound.

## What stays the gate's job

Host to app mapping; sign-in (adapters); coarse entry (account disabled, role `blocked` gives 403, my-apps list, Access
page, in-app requests); same-origin writes and upgrades; stripping inbound identity. The app owns everything finer: read
versus write, per-user data and history, keyed by `req.user.sub` and `req.user.role`.

## The middleware

`core/modules/apps-platform/starter/aidenhq-identity.mjs` (the starter carries it; every app copies it unchanged). No dependencies:

- reads the public keys from `/run/secrets/AIDENHQ_IDENTITY_KEYS` (re-read when its mtime changes);
- verifies `alg` EdDSA, a known `kid`, the signature, that the key's issuer equals `iss` (never anything in the token),
  `aud` = `AIDENHQ_APP`, `exp` not passed, `iat` not in the future (60 s leeway), integer times, `exp > iat` and a
  lifetime of at most 300 s, a well-formed `sub` and a role that isn't `blocked`;
- binds issuer to kind: `aidenhq-gate` may only assert `person`, `aidenhq-apps` only `agent` (`sub` = `agent:<key>`), so
  a leaked agent key can never impersonate a person;
- enforces an agent token's `methods` and `path` when present (403);
- exposes `identify(req) → { sub, email, name, role, kind }` (throws with a status) and `protect(handler, { health })`,
  which wraps the app's whole request handler (and its upgrade handler), sets `req.user` or answers 401. Only `GET` on
  the exact health path passes without a token. Long-lived connections (SSE, WebSocket) are checked once, at request or
  upgrade time.

**The deploy's identity check** (`core/src/apps/app-identity.ts`). A new generation is not routed until its own door refuses a
request with a forged identity or none: the check sends `/`, every declared agent API prefix and HEAD on its health path, each
with a forged token (well formed, signed by a throwaway key) and with none. An answer under 400 served the request without a valid
identity and is a hard finding (the image is never routed); a request with no answer, or no request refused by the middleware at
all, is unconfirmed. An app that serves no HTTP people or agents reach (not exposed, no health path, no agent API) is recorded as
a non-hard "not probed" finding.

## Agents (app_api, app_view)

The gate mints the agent's token (`mintAgent`, `core/modules/apps-platform/gate/src/identity.ts`) with the apps platform's
Ed25519 key (`iss` `aidenhq-apps`, `sub` `agent:<key>`, `kind` agent, `idp` `aidenhq-apps`), in the same header, at its pass door:
the kernel names the agent and the scope, and signs nothing. The token is never shown to the agent and is scrubbed from any
`app_api`/`app_query` answer that echoes it.

- `app_api`: `role: admin` (the default), `methods` the call's one method, `path` the exact path. Only agent keys in the app's
  `api.callers` and only under `api.paths`, enforced by the apps platform. `api` is `{ callers, paths, member_paths? }`; there is no
  static `api.token` (the registry refuses one). With `role: "member"` it reuses `app_view`'s signed-in member identity for
  that one method and path: the same `api.callers` gate and the app's read-access policy (`access.roles`), and a caller's
  own `paths` grant still applies. `member_paths` (plain prefixes, empty by default) widens only an object-form caller, and
  only within that caller's own paths: a member call may reach `api.paths` or a public `member_paths` prefix. Admin calls stay
  limited to `api.paths`, and a plain-string caller already reaches every route. So an agent can POST to a public route as a
  test user and read the app's real status, headers and body (session headers such as `Set-Cookie` are withheld).
- `app_view`: `role: member`, `methods: [GET, HEAD]`.

The key is separate from the gate's own and from the kernel's (`agent_token_key`, which never reaches the gate). The middleware
accepts it for agent identities only, so an agent token cannot impersonate people. An agent's role is fixed by the tool, not granted per caller.

## Keys

The vault holds `identity/gate.pem` and `identity/apps.pem` (Ed25519 private keys, PKCS#8), made by `aidenhq provision --gate`
before every update's `up` (or by the kernel at its first use) and mounted into the gate, their only signer. The kernel
publishes their public halves as a JWK set (`identityKeys`, `core/src/modhost/gate.ts`; each key has `kid` = first 16 characters
of the base64url SHA-256 of its raw public key, and `iss`). Mounts:

- the gate: `identity/gate.pem`, nothing else of the dir;
- every app: the JWK set as the secret `AIDENHQ_IDENTITY_KEYS`, and `AIDENHQ_APP=<name>` in its environment.

There is no JWKS over HTTP: apps cannot reach the host's loopback, and the mounted file works offline. Public keys are not
secret.

## Failure modes

- `keys.json` missing, unreadable or torn mid-write: the middleware refuses (401, or 503 for its own unavailable keys) and
  re-reads on the next request. The identity gate treats a 503 as unconfirmed (an answer that proves nothing), not as proof
  the app checks identity: only a refused request (401/403) shows the middleware ran.
- The gate's key missing: the gate answers 503 for app hosts.
- An app without the middleware: anything that reaches its port is trusted. Shared apps sit on loopback and their own
  networks (no app may `connects` to a shared app), and the deploy's identity check (above) keeps an app that doesn't verify
  `X-AidenHQ-Identity` with the shared middleware from being routed.
