// Compile's shared-access generator (docs/design/access.md, app-identity.md, app-doors.md): the gate's config, cloudflared's config and the host-networked services. Off unless `edge` is set (doors work without it). `edge.ts check [file]` is apply's refusal of any ingress rule whose target isn't the gate.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const GATE_PORT = 3130; // modules/apps-platform/apps-mcp/src/tailnet.ts reserves the same port
export const GATE_URL = `http://127.0.0.1:${GATE_PORT}`;
export const DOOR_PORT = 8447; // the module door: the board's host on this port, through the front door to the gate
/** The one predicate behind 8447; Caddy's site, the public firewall and `tailscale serve` all follow it. */
export const hasFrontDoor = (gate?: { hosts?: Record<string, { door?: boolean; origin?: string }> }) =>
  Object.values(gate?.hosts ?? {}).some((h) => h.door && h.origin?.endsWith(`:${DOOR_PORT}`));
// cloudflared's way to the gate: a unix socket only the two mount, so the gate trusts CF-Connecting-IP there and nowhere else (anything on host loopback reaches GATE_URL).
const GATE_SOCKET = "/run/gate/gate.sock";
export const GATE_SOCKET_URL = `unix:${GATE_SOCKET}`;
const SOCKET_MOUNT = `\${AIDENHQ_DATA_DIR:-./data}/gate/socket:${dirname(GATE_SOCKET)}`;
const BOARD_ORIGIN = "http://127.0.0.1:3121";
const ADMIN_ORIGIN = "http://127.0.0.1:3120";
export const AUTH_PORT = 3129; // the kernel's sign-in listener: sign-in (password mode) and app access (both modes); apps-mcp reserves it too
/** The test-user canary's listener: its own address, never the gate's port, the front door's socket or the tailnet. */
export const TEST_LISTENER_PORT = 3132;
/** The canary browser network's bridge gateway, the only address the test listener binds (ops/vm/canary-net.sh); its own subnet, never the CI runners' or computers'. */
export const TEST_LISTENER_ADDRESS = "10.231.6.1";
const AUTH_URL = `http://127.0.0.1:${AUTH_PORT}`;
const ACCOUNTS_FILE = "/accounts/accounts.json"; // the kernel's account map (email, role, disabled), mounted read-only
const AUTH_SECRET_FILE = "/secrets/auth_listener"; // gate_board_secret in the gate: X-AidenHQ-Gate to 3129 (sign-in, app access)
export const LOGINS = ["access", "password", "header-jwt"];
export const IDENTITY_KEY_FILE = "/secrets/identity_key"; // the vault's identity/gate.pem in the gate: it mints app identity tokens
export const PREVIEWS_FILE = "/previews/previews.json"; // apps-mcp's running previews (data/previews), mounted read-only
const DOORS_FILE = "/previews/doors.json"; // apps-mcp's door apps and their loopback ports, beside the previews file
// Every app apps-mcp serves and its port, for the owner's app sessions (docs/design/app-sessions.md): every gate has them.
const APP_SESSIONS = { file: "/previews/apps.json" };
const PREVIEWS_MOUNT = `\${AIDENHQ_DATA_DIR:-./data}/previews:${dirname(PREVIEWS_FILE)}:ro`;
const sslipBase = (ip: unknown) => `${String(ip).replaceAll(".", "-")}.sslip.io`;
export const PREVIEW_PORTS = [39100, 39399]; // modules/apps-platform/apps-mcp/src/registry.ts PREVIEW_PORTS
// cloudflared 2026.10.7 (multi-arch index), pinned by digest.
const CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2026.10.7@sha256:4955524aeaa379e154023d5a027c250f7b35041a2e7e950cf13f144bc9b9c5ba";
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
type Obj = Record<string, any>;
const fail = (m: string): never => { throw new Error(m); };
const emails = (l: unknown[] | null | undefined, where: string): string[] => (Array.isArray(l ?? []) ? l ?? [] : fail(`${where} must be a list`)).map((e: unknown) => (typeof e === "string" && e.includes("@") ? e.trim().toLowerCase() : fail(`${where}: ${e} is not an email`)));

/** → { gate, cloudflared, compose, urls }, or a door's { gate, cloudflared: null, ... } without `edge`, or null. `apps`: the compiled apps (an app's `share` is the owner's instance.yaml `apps.<name>.share`) and the modules' shared services (`service: true`). `urls`: shared module service compose key → address people open it at (AIDENHQ_APP_URL). */
export function edgeConfig(settings: Obj, apps: Obj[], door: Door = {}) {
  const shared = apps.filter((a: Obj) => a.share?.host);
  // A shared app is reached only through the gate: no other app may join its network (apps-mcp refuses it too).
  for (const a of apps) {
    const t = (a.connects ?? []).find((c: string) => shared.some((x: Obj) => x.name === c));
    if (t) fail(`app ${a.name} connects to ${t}, a shared app: shared apps are reached only through the gate`);
  }
  if (settings.exposure === "gateway") {
    if (shared.length) fail(`app ${shared[0]!.name} has share.host, which exposure gateway doesn't serve: its door is AIDENHQ_APPS_HOST's`);
    return gatewayConfig(settings, door, apps.filter((a) => a.service && !a.share?.host));
  }
  const edge = settings.edge;
  const portal = portalHosts(settings);
  const domain = domainOf(settings);
  if ((portal.length || domain) && !edge) fail("settings.board_hostname, admin_hostname and domain need settings.edge (the tunnel): sudo ops/setup.sh --unattended --exposure cloudflare --domain <your domain>");
  const urls: Obj = Object.fromEntries(shared.filter((a) => a.service).map((a) => [a.service, `https://${a.share.host}`]));
  const moduleDoors = apps.filter((a) => a.service && !a.share?.host);
  if (!edge) {
    if (shared.length) fail(`app ${shared[0]!.name} has share.host, but settings.edge isn't set (docs/setup.md, Shared access)`);
    return doorConfig(settings.exposure, door, moduleDoors);
  }
  const login = settings.app_login ?? "access";
  if (!LOGINS.includes(login)) fail(`settings.app_login must be ${LOGINS.join(" or ")}`);
  const front = login === "header-jwt";
  if (!front && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(edge.tunnel_id ?? ""))) fail("settings.edge.tunnel_id must be the tunnel's UUID");
  for (const k of Object.keys(edge)) if (!["team_domain", "tunnel_id", "my_apps", "previews", "identity", "front", "test_user"].includes(k)) fail(`settings.edge.${k} is not a setting`);
  // An Access application's audience tag: required on every host with app_login access, optional with password.
  const audOf = (aud: unknown, where: string) => {
    if (aud == null && login === "password") return undefined;
    if (login === "header-jwt" && !aud) fail(`${where} needs ${where.startsWith("app") ? "share.aud" : "aud"} (the front door's audience for that host)`);
    if (!aud || typeof aud !== "string") fail(`${where} needs ${where.startsWith("app") ? "share.aud" : "aud"} (its Access application's audience tag)`);
    return aud;
  };
  const owner = emails([settings.owner_email || fail("settings.owner_email is required with edge (the owner is an admin of every shared app)")], "settings.owner_email")[0];

  const hosts: Record<string, Obj> = {};
  for (const a of shared) {
    const s = a.share;
    if (!HOST.test(s.host)) fail(`app ${a.name}: share.host ${s.host} is not a lowercase DNS name`);
    if (hosts[s.host]) fail(`app ${a.name}: share.host ${s.host} is also ${hosts[s.host]!.app}'s`);
    if (/^pr-\d+\./.test(s.host)) fail(`app ${a.name}: share.host ${s.host}: pr-<n>.<host> hosts are previews'`);
    if (!Number.isInteger(a.port)) fail(`app ${a.name}: share.host needs a port`);
    if (a.port === GATE_PORT) fail(`app ${a.name}: port ${GATE_PORT} is the gate's`);
    if (a.port === AUTH_PORT) fail(`app ${a.name}: port ${AUTH_PORT} is the kernel's sign-in listener`);
    if ((s.groups ?? []).length) fail(`app ${a.name}: share.groups come in phase 2`);
    for (const k of ["viewers", "admins"]) if (s[k] !== undefined) fail(`app ${a.name}: share.${k} is gone: app admins are named on the board (Accounts, App admins) and set roles on the app's Access page`);
    const def = s.default_role;
    if (def !== undefined && (!/^[a-z][a-z0-9-]{1,30}$/.test(String(def)) || def === "admin")) fail(`app ${a.name}: share.default_role must be a role name, never admin`);
    hosts[s.host] = { app: a.name, port: a.port, ...(a.service ? { service: true } : {}), ...(audOf(s.aud, `app ${a.name}: share.host`) ? { aud: s.aud } : {}), ...(def ? { default_role: def } : {}) };
  }
  let myApps: Obj | undefined;
  if (edge.my_apps) {
    const m = edge.my_apps;
    for (const k of Object.keys(m)) if (!["host", "aud"].includes(k)) fail(`settings.edge.my_apps.${k} is not a setting`);
    if (!HOST.test(String(m.host ?? ""))) fail(`settings.edge.my_apps.host ${m.host} is not a lowercase DNS name`);
    if (hosts[m.host]) fail(`settings.edge.my_apps.host ${m.host} is also ${hosts[m.host]!.app}'s`);
    myApps = { host: m.host, ...(audOf(m.aud, "settings.edge.my_apps") ? { aud: m.aud } : {}) };
  }
  if (!myApps) fail("settings.edge.my_apps.host is required: it serves My apps, each app's Access page and (password mode) sign-in");
  let previews;
  if (edge.previews) {
    if (edge.previews !== true) fail("settings.edge.previews is true or absent (previews take each app's own Access audience)");
    previews = { file: PREVIEWS_FILE, ports: PREVIEW_PORTS };
  }
  let identity: Obj | undefined, frontDoor: Obj | undefined;
  if (front) {
    const i = edge.identity ?? fail("settings.edge.identity is required with app_login header-jwt");
    for (const k of Object.keys(i)) if (!["header", "issuer", "jwks_url", "auth_method"].includes(k)) fail(`settings.edge.identity.${k} is not a setting`);
    if (!/^[a-z0-9-]+$/.test(String(i.header ?? ""))) fail("settings.edge.identity.header must be a lowercase header name");
    for (const k of ["issuer", "jwks_url"]) if (!/^https:\/\/[^\s/]+(\/\S*)?$/.test(String(i[k] ?? ""))) fail(`settings.edge.identity.${k} must be an https URL`);
    if (i.auth_method !== undefined && (typeof i.auth_method !== "string" || !i.auth_method)) fail("settings.edge.identity.auth_method must be a non-empty string");
    identity = { header: i.header, issuer: i.issuer, jwks_url: i.jwks_url, ...(i.auth_method ? { auth_method: i.auth_method } : {}) };
    const f = edge.front ?? fail("settings.edge.front is required with app_login header-jwt: { address: <tailnet IP>, port }");
    for (const k of Object.keys(f)) if (!["address", "port"].includes(k)) fail(`settings.edge.front.${k} is not a setting`);
    const o = String(f.address ?? "").split(".").map(Number);
    if (o.length !== 4 || !o.every((n, k) => Number.isInteger(n) && n >= 0 && n <= 255 && String(n) === String(f.address).split(".")[k]) || o[0] !== 100 || o[1]! < 64 || o[1]! > 127) fail("settings.edge.front.address must be a tailnet IPv4 address (100.64.0.0/10)");
    if (!Number.isInteger(f.port) || f.port < 1024 || f.port > 65535 || f.port === AUTH_PORT || f.port === GATE_PORT) fail(`settings.edge.front.port must be 1024-65535, never ${AUTH_PORT} or ${GATE_PORT}`);
    frontDoor = { address: f.address, port: f.port };
  } else for (const k of ["identity", "front"]) if (edge[k] !== undefined) fail(`settings.edge.${k} is only for app_login header-jwt`);
  // The test user: its own account (never the owner's or any existing one), and only apps this instance really shares.
  let testUser: Obj | undefined;
  if (edge.test_user !== undefined) {
    const t = edge.test_user;
    if (!t || typeof t !== "object" || Array.isArray(t)) fail("settings.edge.test_user must be { email, apps }");
    for (const k of Object.keys(t)) if (!["email", "apps"].includes(k)) fail(`settings.edge.test_user.${k} is not a setting`);
    const email = typeof t.email === "string" ? t.email.trim().toLowerCase() : "";
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 200) fail("settings.edge.test_user.email must be an email address");
    if (email === owner) fail("settings.edge.test_user.email must not be the owner's");
    if (!Array.isArray(t.apps) || !t.apps.length) fail("settings.edge.test_user.apps must list at least one shared app");
    const seen = new Set<string>();
    for (const a of t.apps) {
      if (typeof a !== "string" || !/^[a-z][a-z0-9-]{1,30}$/.test(a)) fail(`settings.edge.test_user.apps: ${a} is not an app name`);
      if (seen.has(a)) fail(`settings.edge.test_user.apps names ${a} twice`);
      seen.add(a);
      const shared = apps.find((x: Obj) => x.name === a && x.share?.host) ?? fail(`settings.edge.test_user.apps: ${a} isn't a shared app with a share.host`);
      // A module service shared through the gate isn't resolvable by apps-mcp's registry: the canary would fail before minting.
      if (shared.service) fail(`settings.edge.test_user.apps: ${a} is a module service, not an app app_page_canary can open`);
    }
    testUser = { email, apps: [...seen] };
  }
  const gateHosts = [...Object.entries(hosts), ...(myApps ? [[myApps.host, myApps]] : [])];
  if (portal.length && front) fail("settings.board_hostname and admin_hostname need the tunnel, not app_login header-jwt");
  for (const { hostname, setting } of portal) {
    const other = gateHosts.find(([h]) => h === hostname)?.[0] ?? (previews ? Object.keys(hosts).find((h) => hostname.endsWith(`.${h}`)) : undefined);
    if (other) fail(`settings.${setting} ${hostname} collides with the shared host ${other}`);
  }
  // Local's own app doors stay off here: their http origin is the gate's for every host, and shared hosts are https.
  let doors: { hosts: Obj; signin: string; doors?: Obj } | undefined;
  if (domain) {
    if (login !== "password") fail("settings.domain needs app_login password: doors sign in on the admin listener");
    if (moduleDoors.length > 1) fail(`modules ${moduleDoors.map((a) => a.name).join(", ")} each share a service with no host: the module door serves one (give the others a host)`);
    const at = `door.${domain}`;
    doors = { hosts: Object.fromEntries(moduleDoors.map((a) => [at, { app: a.name, port: a.port, door: true, origin: `https://${at}` }])), signin: `https://${portal[1]!.hostname}`, doors: { base: domain, file: DOORS_FILE } };
  } else if (login === "password" && settings.exposure !== "cloudflare") {
    const d = doorConfig(settings.exposure, door, moduleDoors)?.gate;
    if (d?.signin) doors = { hosts: d.hosts, signin: d.signin, ...(d.doors && !d.origin ? { doors: d.doors } : {}) };
  }
  for (const [h, x] of Object.entries<Obj>(doors?.hosts ?? {})) {
    const other = gateHosts.find(([g]) => g === h)?.[0] ?? portal.find((p) => p.hostname === h)?.setting;
    if (other) fail(`the module door's host ${h} is also ${other}'s`);
    urls[moduleDoors.find((a) => a.name === x.app)!.service] = x.origin;
  }
  // App names that are this instance's own hosts under the doors' base (board, signin, apps, door): never an app door.
  if (doors?.doors) {
    const base = doors.doors.base;
    const reserved = [...gateHosts.map(([h]) => h), ...portal.map((p) => p.hostname), ...Object.keys(doors.hosts), ...(domain ? [`door.${domain}`] : [])].filter((h) => h.endsWith(`.${base}`) && !h.slice(0, -base.length - 1).includes(".")).map((h) => h.slice(0, -base.length - 1));
    if (reserved.length) doors.doors.reserved = [...new Set(reserved)].sort();
  }
  const anyAud = gateHosts.some(([, h]) => h.aud);
  const team = /^([a-z0-9-]+)\.cloudflareaccess\.com$/.exec(String(edge.team_domain ?? ""))?.[1];
  if (front && edge.team_domain != null) fail("settings.edge.team_domain isn't used with app_login header-jwt");
  if (!front && !team && (login === "access" || anyAud || edge.team_domain != null)) fail("settings.edge.team_domain must be <team>.cloudflareaccess.com");
  const issuer = team && `https://${team}.cloudflareaccess.com`;
  const gate: Obj = {
    port: GATE_PORT, login, ...(issuer ? { issuer, certs_url: `${issuer}/cdn-cgi/access/certs` } : {}),
    ...(identity ? { identity, front: frontDoor } : { socket: GATE_SOCKET }),
    auth_url: AUTH_URL, auth_secret_file: AUTH_SECRET_FILE, accounts_file: ACCOUNTS_FILE, identity_key_file: IDENTITY_KEY_FILE, owner_email: owner,
    ...(myApps ? { my_apps: myApps } : {}), hosts, ...(previews ? { previews } : {}), app_sessions: APP_SESSIONS,
    // Both or neither: a test user with no listener (or the reverse) would be a half-open door, so compile never writes one.
    ...(testUser ? { test_user: testUser, test_listener: { address: TEST_LISTENER_ADDRESS, port: TEST_LISTENER_PORT } } : {}),
  };
  if (doors) Object.assign(gate, { hosts: { ...hosts, ...doors.hosts }, signin: doors.signin, ...(doors.doors ? { doors: doors.doors } : {}) });
  // Previews: *.<host> per shared app after every exact host (cloudflared takes the first match).
  const wild = previews ? Object.entries(hosts).map(([h, x]) => [`*.${h}`, x]) : [];
  const cloudflared = front ? null : {
    tunnel: edge.tunnel_id,
    "credentials-file": "/run/secrets/cloudflared_credentials",
    ingress: [
      // The board and its sign-in listener: no Access (board sign-in is the gate), the public Host passed through.
      ...portal.map(({ hostname, service }) => ({ hostname, service, originRequest: { httpHostHeader: hostname } })),
      // cloudflared checks the Access token too (second layer); only a password-mode host without an aud goes without Access.
      ...[...gateHosts, ...(domain ? Object.keys(doors!.hosts).map((h) => [h, {}]) : []), ...wild].map(([hostname, h]) => ({ hostname, service: GATE_SOCKET_URL, ...(h.aud ? { originRequest: { access: { required: true, teamName: team, audTag: [h.aud] } } } : {}) })),
      ...(domain ? [{ hostname: `*.${domain}`, service: GATE_SOCKET_URL }] : []),
      { service: "http_status:404" },
    ],
  };
  const hardening = HARDENING;
  const compose = {
    services: {
      gate: gateService([
        PREVIEWS_MOUNT,
        // cloudflared's socket (the gate listens there too); not with a front door.
        ...(front ? [] : [SOCKET_MOUNT]),
      ]),
      // Outbound only, locally managed. The label carries the ingress's hash so compose recreates cloudflared when its config changes (it reads it once).
      ...(front ? {} : { cloudflared: { ...hardening, labels: { "aidenhq.ingress-sha256": createHash("sha256").update(JSON.stringify(cloudflared)).digest("hex") }, image: CLOUDFLARED_IMAGE, network_mode: "host", command: ["tunnel", "--config", "/etc/cloudflared/config.yml", "run"], volumes: ["./config/cloudflared.yml:/etc/cloudflared/config.yml:ro", SOCKET_MOUNT], secrets: ["cloudflared_credentials"], depends_on: ["gate"] } }),
    },
    secrets: front ? {} : { cloudflared_credentials: { file: "${AIDENHQ_SECRETS_DIR}/cloudflared_credentials.json" } },
  };
  return { gate, cloudflared, compose, urls };
}

const HARDENING = { security_opt: ["no-new-privileges:true"], cap_drop: ["ALL"], restart: "unless-stopped", user: "${PUID:-1000}:${PGID:-100}", read_only: true };
/** The gate's service (host networking: 127.0.0.1:<GATE_PORT>). */
const gateService = (extra: string[]) => ({
  ...HARDENING, build: "./modules/apps-platform/gate", image: "aidenhq/gate:local", network_mode: "host", environment: { GATE_CONFIG: "/config/gate.json" },
  // Sees only its signing key (identity/gate.pem, read-only) and the kernel's account map, never data/kernel (no sessions, hashes, TOTP).
  volumes: [
    "./config/gate.json:/config/gate.json:ro", `\${AIDENHQ_DATA_DIR:-./data}/gate/accounts.json:${ACCOUNTS_FILE}:ro`,
    `\${AIDENHQ_SECRETS_DIR}/identity/gate.pem:${IDENTITY_KEY_FILE}:ro`,
    `\${AIDENHQ_SECRETS_DIR}/gate_board_secret:${AUTH_SECRET_FILE}:ro`,
    ...extra,
  ],
});

function portalHosts(settings: Obj): { setting: string; hostname: string; service: string }[] {
  const [b, a] = [settings.board_hostname, settings.admin_hostname].map((v) => (v == null || v === "" ? undefined : v));
  if (b === undefined && a === undefined) return [];
  if (b === undefined || a === undefined) return fail("settings.board_hostname and settings.admin_hostname are set together (board sign-in hands off to the admin listener)");
  if (settings.exposure !== "cloudflare") fail("settings.board_hostname and admin_hostname are for exposure cloudflare");
  for (const [k, v] of [["board_hostname", b], ["admin_hostname", a]]) if (typeof v !== "string" || !HOST.test(v)) fail(`settings.${k} ${v} is not a lowercase DNS name`);
  if (b === a) fail("settings.board_hostname and admin_hostname must differ");
  return [{ setting: "board_hostname", hostname: b, service: BOARD_ORIGIN }, { setting: "admin_hostname", hostname: a, service: ADMIN_ORIGIN }];
}

function domainOf(settings: Obj): string | undefined {
  const d = settings.domain;
  if (d == null || d === "") return undefined;
  if (settings.exposure !== "cloudflare") fail("settings.domain is for exposure cloudflare");
  if (typeof d !== "string" || !HOST.test(d)) fail(`settings.domain ${d} is not a lowercase DNS name`);
  if (!portalHosts(settings).length) fail("settings.domain needs board_hostname and admin_hostname");
  return d;
}

interface Door { publicIp?: string; adminUrl?: string; boardUrl?: string; appsHost?: string }

/**
 * The kernel admin listener's paths (kernel/src/admin.ts ROUTES, minus `/` and `/approvals`, which only redirect to the board)
 * plus the platform's ops routes: on a hosted instance's one host, these go to the kernel and the rest to the board.
 */
const KERNEL_PATHS = ["/healthz", "/readyz", "/setup", "/auth/sign-in", "/auth/oidc", "/auth/totp", "/auth/set-password", "/auth/enrol", "/auth/password", "/auth/sign-out", "/owner", "/updates", "/.well-known/oauth-authorization-server", "/oauth2", "/oauth", "/v1/ops"];
export const GATEWAY_PORT = 8080;

/**
 * exposure gateway (hosted, docs/design/hosted.md): the gate is the instance's one ingress target, on 0.0.0.0:8080 in its own
 * pod. The instance's host (AIDENHQ_ADMIN_URL's) passes through to the kernel's admin listener and the board; apps and
 * module doors open at AIDENHQ_APPS_HOST (one host per app, `{app}` in it) to signed-in admins, as local doors do. No
 * service is compiled for it: the chart runs the gate.
 */
function gatewayConfig(settings: Obj, { adminUrl, appsHost }: Door, moduleDoors: Obj[]) {
  if (settings.edge) fail("settings.edge isn't used with exposure gateway: the platform's ingress is the instance's door");
  const host = (() => { try { return new URL(String(adminUrl)).hostname; } catch { return fail("exposure gateway needs AIDENHQ_ADMIN_URL, the instance's https address (the chart sets it)"); } })();
  if (appsHost !== undefined && appsHost !== "" && !/^[a-z0-9.-]*\{app\}[a-z0-9.-]*\.[a-z]{2,63}$/.test(appsHost)) fail("AIDENHQ_APPS_HOST must be a lowercase host name with {app} in it");
  // `--` before {app} parts the handle from the app name: the handle itself never has one.
  if (appsHost && appsHost.split("{app}")[0]!.replace(/--$/, "").includes("--")) fail("AIDENHQ_APPS_HOST: only the separator before {app} may be --");
  const hosts: Obj = {}, urls: Obj = {};
  for (const a of appsHost ? moduleDoors : []) {
    const h = appsHost!.replace("{app}", a.name);
    hosts[h] = { app: a.name, port: a.port, host: a.service, door: true, origin: `https://${h}` };
    urls[a.service] = `https://${h}`;
  }
  const gate: Obj = {
    port: GATEWAY_PORT, address: "0.0.0.0", login: "password", auth_url: "http://kernel:3129", auth_secret_file: AUTH_SECRET_FILE, accounts_file: ACCOUNTS_FILE, identity_key_file: IDENTITY_KEY_FILE,
    hosts, signin: `https://${host}`, instance: { host, kernel: "http://kernel:3120", board: "http://board:3121", kernel_paths: KERNEL_PATHS },
    ...(appsHost ? { doors: { base: appsHost, file: DOORS_FILE } } : {}), app_sessions: APP_SESSIONS,
  };
  return { gate, cloudflared: null, compose: { services: {}, secrets: {} }, urls };
}

/** The gate without `edge`: app sessions always; doors on `local` <app>.localhost:<GATE_PORT> over http, `public` <app>.<ip-with-dashes>.sslip.io through Caddy, plus the module door. Sign-in is the admin listener's, never the gate's. */
function doorConfig(exposure: unknown, { publicIp, adminUrl, boardUrl }: Door = {}, moduleDoors: Obj[] = []) {
  let doors: Obj | undefined, origin: Obj | undefined, signin: string | undefined;
  // A local door is the viewer's own loopback: only where the board is too (not a LAN VM's board on a LAN address).
  const loopback = !boardUrl || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(boardUrl);
  if (exposure === "local" && loopback) {
    doors = { base: "localhost", file: DOORS_FILE };
    origin = { scheme: "http", port: GATE_PORT };
    signin = adminUrl || "http://localhost:3120";
  } else if (exposure === "public" && publicIp) {
    doors = { base: sslipBase(publicIp), file: DOORS_FILE };
    signin = adminUrl || `https://${publicIp}:8446`;
  } else if ((exposure ?? "tailscale") === "tailscale" && /^https:\/\//.test(boardUrl ?? "") && adminUrl) signin = adminUrl;
  if (signin && moduleDoors.length > 1) fail(`modules ${moduleDoors.map((a) => a.name).join(", ")} each share a service with no host: the module door serves one (give the others a host)`);
  const hosts: Obj = {}, urls: Obj = {};
  for (const a of signin ? moduleDoors : []) {
    // The board's host name (cookies ignore ports; the gate keeps its session apart).
    const board = new URL(boardUrl || "http://localhost:3121");
    const at = `${board.protocol}//${board.hostname}:${exposure === "local" ? GATE_PORT : DOOR_PORT}`;
    // `frame`: the board may frame it (the Studio's Plan pane embeds the plan's Primer document).
    hosts[board.hostname] = { app: a.name, port: a.port, door: true, origin: at, frame: [board.origin] };
    urls[a.service] = at;
  }
  const gate: Obj = {
    port: GATE_PORT, login: "password", auth_url: AUTH_URL, auth_secret_file: AUTH_SECRET_FILE, accounts_file: ACCOUNTS_FILE, identity_key_file: IDENTITY_KEY_FILE,
    hosts, ...(origin ? { origin } : {}), ...(doors ? { doors } : {}), ...(signin ? { signin } : {}), app_sessions: APP_SESSIONS,
  };
  return { gate, cloudflared: null, compose: { services: { gate: gateService([PREVIEWS_MOUNT]) }, secrets: {} }, urls };
}

/** Refuses any ingress whose target isn't the gate: only hostname → GATE_SOCKET_URL rules (plus the cloudflare board/admin rules once each), then the 404 catch-all. Every rule requires Access except with app_login password; wildcards are `*.<host>` of an exact gate rule above (previews) or `*.<domain>` (doors base), last before the 404, without Access. */
export function checkIngress(cfg: Obj | undefined, { login = "access", exposure = "", domain = "" }: { login?: string; exposure?: string; domain?: string } = {}) {
  const bad = (m: string): never => fail(`cloudflared ingress refused: ${m}`);
  for (const k of Object.keys(cfg ?? {})) if (!["tunnel", "credentials-file", "ingress"].includes(k)) bad(`unexpected key ${k}`);
  const rules = cfg?.ingress;
  if (!Array.isArray(rules) || !rules.length) bad("no ingress");
  const last = rules.at(-1);
  if (JSON.stringify(last) !== JSON.stringify({ service: "http_status:404" })) bad("the last rule must be the 404 catch-all");
  const seen = new Set(), portal = new Set<string>(), exact = new Set<string>();
  for (const r of rules.slice(0, -1)) {
    for (const k of Object.keys(r)) if (!["hostname", "service", "originRequest"].includes(k)) bad(`rule key ${k}`);
    // A wildcard is one leading `*.` label (preview hosts), never alone on a top-level domain.
    if (typeof r.hostname !== "string" || !HOST.test(r.hostname.replace(/^\*\.(?=[^.]+\.)/, "x.")) || seen.has(r.hostname)) bad(`hostname ${r.hostname}`);
    seen.add(r.hostname);
    if ((r.service === BOARD_ORIGIN || r.service === ADMIN_ORIGIN) && !portal.has(r.service) && JSON.stringify(r.originRequest) === JSON.stringify({ httpHostHeader: r.hostname })) {
      if (exposure !== "cloudflare") bad(`${r.hostname} → ${r.service}: the board and sign-in listener are exposed only in cloudflare mode`);
      if (r.hostname.startsWith("*.")) bad(`${r.hostname}: a portal rule names one exact hostname`);
      portal.add(r.service);
      continue;
    }
    if (r.service !== GATE_SOCKET_URL) bad(`${r.hostname} → ${r.service} (only ${GATE_SOCKET_URL}, the gate)`);
    for (const k of Object.keys(r.originRequest ?? {})) if (k !== "access") bad(`${r.hostname}: originRequest.${k}`);
    if (r.hostname === `*.${domain}` && domain) {
      if (exposure !== "cloudflare" || login !== "password" || r.originRequest || r !== rules.at(-2)) bad(`${r.hostname}: the domain's wildcard is the last rule, without Access, in cloudflare exposure with app_login password`);
      continue;
    }
    if (r.hostname.startsWith("*.") && !exact.has(r.hostname.slice(2))) bad(`${r.hostname}: a wildcard covers an exact gate host above it`);
    if (!r.hostname.startsWith("*.")) exact.add(r.hostname);
    if ((login !== "password" || r.originRequest) && r.originRequest?.access?.required !== true) bad(`${r.hostname}: Access must be required`);
  }
  if (portal.size === 1) bad("the board and the sign-in listener go together (both rules or neither)");
}

export const checkCompiled = (cfg: Obj | undefined, gate: Obj | undefined, exposure: string) =>
  checkIngress(cfg, { login: gate?.login === "password" ? "password" : "access", exposure, domain: typeof gate?.doors?.base === "string" ? gate.doors.base : "" });

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "check") {
  const file = process.argv[3] ?? "config/cloudflared.yml";
  if (!existsSync(file)) process.exit(0); // edge off
  // The login mode and doors base come from the gate's config beside it; anything unreadable means the strict (access) check.
  let exposure = "", gate: Obj | undefined;
  // ignore: a missing or unreadable file reads as none
  try { exposure = readFileSync(join(dirname(file), "exposure"), "utf8").trim(); } catch {}
  // ignore: an unreadable or malformed file reads as none
  try { gate = JSON.parse(readFileSync(join(dirname(file), "gate.json"), "utf8")); } catch {}
  try {
    // Loaded here only: setup.sh runs front-door.ts from a root copy that has no node_modules, and imports this file for DOOR_PORT.
    const { default: YAML } = await import("yaml");
    checkCompiled(YAML.parse(readFileSync(file, "utf8")), gate, exposure);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

/** The admin listener's proof through the tunnel. `/healthz` answers before the Host allowlist, so a kernel holding the previous admin host would pass it: /auth/sign-in is a route the allowlist gates (auth none in kernel/src/admin.ts ROUTES). Its CSP `form-action` also names the board origin the kernel was compiled with, so a kernel still holding the previous board origin fails even when the host is accepted. `login: oidc` has no password page there: the kernel redirects to /auth/oidc/start, which still proves the host was accepted. */
export function adminProof(board: string, admin: string, get: (url: string) => Promise<Response | undefined>) {
  return async () => {
    const r = await get(`https://${admin}/auth/sign-in`);
    if (!r) return false;
    // OIDC mode: the sign-in page is a redirect to the provider start on this same host, which the Host allowlist already let through. Another origin (a redirect rule pointing elsewhere) is not this instance's answer.
    if ([302, 303, 307, 308].includes(r.status)) return (() => { try { const to = new URL(r.headers.get("location") ?? "", `https://${admin}`); return to.origin === `https://${admin}` && to.pathname === "/auth/oidc/start"; } catch { return false; } })();
    if (r.status !== 200) return false;
    const body = await r.text().catch(() => "");
    if (/<title>Refused/.test(body)) return false;
    const formAction = (r.headers.get("content-security-policy") ?? "").split(";").map((d) => d.trim()).find((d) => d.startsWith("form-action "));
    return (formAction?.slice("form-action ".length).split(/\s+/) ?? []).includes(`https://${board}`);
  };
}

/** Setup's proof that cloudflare exposure answers through the tunnel, via answers only this instance's origin gives (Cloudflare's certificate answers even with the tunnel down): board API 401 without sign-in, the admin sign-in page answers for this board, My apps and the module door send a visitor to sign in. */
async function waitForTunnel(o: { board: string; admin: string; myApps: string; door?: string }, seconds = 300) {
  const until = Date.now() + seconds * 1000;
  // ignore: an unreachable edge reads as a failed check
  const get = (url: string) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  const checks: [string, () => Promise<boolean>][] = [
    [`https://${o.board}/api/board answers 401`, async () => (await get(`https://${o.board}/api/board`))?.status === 401],
    [`https://${o.admin}/auth/sign-in answers as this instance's sign-in`, adminProof(o.board, o.admin, get)],
    [`https://${o.myApps}/ sends you to sign in`, async () => (await get(`https://${o.myApps}/`))?.status === 302],
    ...(o.door ? [[`https://${o.door}/ sends you to ${o.admin}`, async () => { const r = await get(`https://${o.door}/`); return r?.status === 302 && (r.headers.get("location") ?? "").startsWith(`https://${o.admin}/auth/handoff?`); }] as [string, () => Promise<boolean>]] : []),
  ];
  for (;;) {
    const failing = [];
    for (const [what, ok] of checks) if (!(await ok())) failing.push(what);
    if (!failing.length) return [];
    if (Date.now() > until) return failing;
    await new Promise((r) => setTimeout(r, 5000));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "image") console.log(CLOUDFLARED_IMAGE);
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "zone") {
  // zone <domain>: a zone apex, not a name inside one: routed names must be one label under it or Universal SSL doesn't cover them.
  const d = process.argv[3]!;
  const why = await (await import("node:dns")).promises.resolveNs(d).then((ns) => (ns.length ? "" : "none"), (e: NodeJS.ErrnoException) => (["ENODATA", "ENOTFOUND"].includes(String(e.code)) ? "none" : `lookup failed (${e.code}): check this host's DNS and run setup again`));
  if (why) {
    console.error(why === "none" ? `${d} is not a zone of its own (it has no NS records): give the domain you added to your Cloudflare account, for example example.com, not a name under it` : `${d}: ${why}`);
    process.exit(1);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "wait") {
  const [board, admin, gateFile, seconds] = process.argv.slice(3);
  let g: Obj = {};
  // ignore: an unreadable or malformed file reads as none
  try { g = JSON.parse(readFileSync(gateFile!, "utf8")); } catch {}
  const door = Object.entries<Obj>(g.hosts ?? {}).find(([host, h]) => h.door && h.origin === `https://${host}`)?.[0];
  const failing = await waitForTunnel({ board: board!, admin: admin!, myApps: String(g.my_apps?.host ?? "my apps (no config/gate.json)"), ...(door ? { door } : {}) }, Number(seconds) || 300);
  if (failing.length) {
    console.error(`not answering through the tunnel: ${failing.join("; ")}`);
    process.exit(1);
  }
}

/** Fails when two services claim one host port; `claims`: [port, who] the platform holds outside compose. The same `who` may repeat. */
export function checkPorts(composes: Obj[], claims: [number | string, string][] = []) {
  const owner = new Map<number, string>();
  const claim = (port: number, who: string) => {
    if (owner.has(port) && owner.get(port) !== who) fail(`port ${port} is claimed by both ${owner.get(port)} and ${who}`);
    owner.set(port, who);
  };
  for (const [port, who] of claims) claim(Number(port), who);
  for (const c of composes) for (const [name, svc] of Object.entries<Obj>(c?.services ?? {})) {
    for (const p of svc.ports ?? []) {
      // "ip:host:container", "host:container" or a long form; ${VAR:-default} resolves to its default.
      const parts = (typeof p === "object" ? String(p.published ?? "") : String(p).replace(/\$\{[A-Z0-9_]+:-([^}]*)\}/g, "$1")).split(":");
      const host = typeof p === "object" ? parts[0] : parts.length >= 2 ? parts.at(-2) : "";
      if (/^\d+$/.test(host!)) claim(Number(host), name);
    }
  }
}
