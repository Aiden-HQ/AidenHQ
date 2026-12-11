// The rendered compose file (plan p7 Task 3): the one topology a release runs. It holds only image digests, exposure ports and the
// paths below, never a setting (spec 4.7); rendering twice with the same input is byte-identical. The body is JSON, which is valid
// YAML, so the output has one stable shape and the updater needs no YAML library.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { CoreManifest } from "./decide.ts";
import { reserveBytes, type ModuleServiceSpec } from "../kinds/index.ts";
import { TRUSTED_WEB, trustedOf, type TrustedWeb } from "./trusted-web.ts";
import { isModuleServices, moduleNetwork, placeModuleServices, renderModuleServices, vaultFiles } from "./module-services.ts";

export type Paths = { opt: string; data: string; secrets: string; dumps: string; run: string };
export const Paths: Paths = {
  opt: "/opt/aidenhq",
  data: "/var/lib/aidenhq",
  secrets: "/var/lib/aidenhq/secrets",
  dumps: "/var/lib/aidenhq/dumps",
  run: "/run/aidenhq",
};

/** The master key every secret in the database is sealed with: made once by the installer, read only by the kernel's image. */
export const masterKeyFile = (p: Pick<Paths, "data">): string => `${p.data}/master.key`;
/** What a backup records of its master key: a hash of the key, enough to tell it from another install's and nothing to decrypt with. */
export const keyFingerprint = (keyText: string): string => createHash("sha256").update(Buffer.from(keyText.trim(), "base64")).digest("hex");

/** How the install is reached. `ip` of a tailscale mode is this host's tailnet address, where 443 is published. */
export type Exposure =
  | { mode: "local"; lan: false }
  /** The LAN variant publishes the board on this host's own LAN address as well as loopback (sign-ins there finish by paste-back). */
  | { mode: "local"; lan: true; ip: string }
  /** `redirect`: ports of a legacy install's own addresses (its admin listener's 8446) that answer with a redirect to the board. */
  | { mode: "public"; ip: string; redirect?: number[] | undefined }
  /** `port`: the board's https port when it is not 443 (a legacy install whose board was `https://<name>:8443`; it stays the origin,
   * so callbacks registered with vendors, push and installed apps keep working); `redirect`: ports that answer with a redirect to it.
   * `apps`: a legacy install's old apps-node URLs, each answering with a redirect to its app's door (apps-node.ts). */
  | { mode: "tailscale"; name: string; ip: string; port?: number | undefined; redirect?: number[] | undefined; apps?: AppPort[] | undefined }
  /** `hosts`: the app hostnames the tunnel routes with a rule of their own (outside the domain's wildcard). `apps`: every app
   * hostname the owner shares, in-zone or not, so a module's own name can never take an app's. */
  | { mode: "cloudflare"; domain: string; hosts?: string[] | undefined; apps?: string[] | undefined };

/** Where a front door (a hosting platform that signs people in and passes a signed identity header) reaches the gate. */
export type Front = { address: string; port: number };

export const HEADER = "# written by aidenhq-updater; edits are replaced\n";
export const PROJECT = "aidenhq";
/** The compose network the migrator and `open` run on (project name, then the network's). */
export const INTERNAL_NETWORK = `${PROJECT}_internal`;
/** The user the images run as; the vault view and every volume belong to it. */
export const UID = 10001;
const BOARD_PORT = 3121;
const APPS_PORT = 3130;
/** Caddy's own listener for the apps' doors reached from a LAN or tailnet (published on the host's address there as 3130). */
const APPS_OUTSIDE_PORT = 3132;
/** The module door's port on the board's own host name, in public and tailscale (cloudflare's door is its own name; local's is the gate's port). */
export const DOOR_PORT = 8447;
/** `${settings.door_url}` in a module service's environment: filled here from the exposure (the manifest's own name for it; the updater imports no SDK). */
const DOOR_SETTING = "door_url";
const KERNEL_PORT = 3000;
// The computers network's gateway: where the launcher binds its box listener (core/launcher/computer-net.sh's host-network route).
const BOX_GATEWAY = "10.231.10.1";
// The launcher's control listener: on the computers network's gateway address, where the kernel container reaches it and computer-net.sh's
// rule (one allowed port, 8200) keeps every box out.
const LAUNCHER_CONTROL_PORT = 8201;

/** The release's CI runner image key: the core release builds it from core/modules/ci/runner. */
const CI_RUNNER_IMAGE = "ci-runner";
export const RESERVED = new Set(["postgres", "kernel", "caddy", "cloudflared", "launcher", "gate", "front"]);
// The apps gate: its visitor door is Caddy's upstream (3130), its app door (3131) is reached over the app networks.
const GATE_CONTAINER = `${PROJECT}-gate-1`;
const POSTGRES_CONTAINER = `${PROJECT}-postgres-1`;
const APP_POOL = "10.232.0.0/16";
/** The origin the Board is reached at in this mode: what its cookies, its CSRF check and an https-only sign-in must name. */
export function originOf(e: Exposure): string {
  switch (e.mode) {
    case "local":
      // The LAN variant is browsed at the LAN address, so that is the origin its CSRF check and cookies name.
      return e.lan ? `http://${e.ip}:${BOARD_PORT}` : `http://localhost:${BOARD_PORT}`;
    case "public":
      return `https://${e.ip}`;
    case "tailscale":
      return e.port && e.port !== 443 ? `https://${e.name}:${e.port}` : `https://${e.name}`;
    case "cloudflare":
      return `https://board.${e.domain}`;
  }
}

/** The ports that answer with a redirect to the board: 443 when the board kept another port, and a legacy install's other addresses. */
export function redirectPorts(e: Exposure): number[] {
  if (e.mode === "tailscale") return [...new Set([...(e.port && e.port !== 443 ? [443] : []), ...(e.redirect ?? [])])];
  if (e.mode === "public") return e.redirect ?? [];
  return [];
}

/** The https ports Caddy publishes besides 443 and the door: the board's kept port and the redirecting ones. */
export function keptPorts(e: Exposure): number[] {
  const board = e.mode === "tailscale" && e.port && e.port !== 443 ? [e.port] : [];
  return [...board, ...redirectPorts(e).filter((p) => p !== 443)];
}

/** One old apps-node URL of a legacy tailnet install: the port it was served on, its app, and the Caddy redirect site's own host port
 * (`site`, kept-addresses.ts: allocated once so it never takes the board's kept ports or the front door's). */
export type AppPort = { port: number; app: string; site?: number | undefined };
/** Caddy's site for the i-th old apps-node URL, on the tailnet address: the apps node's serve sends that port there. */
const APPS_NODE_BASE = 3300;
export const APPS_NODE_MAX = 100;
const appsNodePort = (i: number): number => APPS_NODE_BASE + i;
/** The redirect site's host port for the i-th old app URL: the one its record carries, else the base's own. */
export const appSitePort = (a: AppPort, i: number): number => a.site ?? appsNodePort(i);
/** One free port from 3300 up for each old app URL's redirect site, skipping every address already taken on the host's tailnet address
 * (the board's kept ports and the front door's): the site is internal, so it moves rather than failing the board's switch. */
export function appsNodeSites(count: number, taken: number[] = []): number[] {
  const used = new Set(taken);
  const sites: number[] = [];
  for (let p = APPS_NODE_BASE; sites.length < count; p++) if (!used.has(p)) sites.push(p);
  return sites;
}

/** `e` without the kept addresses the front door (`app_front`) binds; the board's own port falls back to 443. An old app URL's redirect
 * site is not dropped here (its record keeps the port): the caller refuses the front door, never the URL. */
export function withoutFront(e: Exposure, front: Front | null | undefined): { exposure: Exposure; dropped: number[] } {
  if (!front || (e.mode !== "tailscale" && e.mode !== "public")) return { exposure: e, dropped: [] };
  if (e.mode === "public") {
    if (!keptPorts(e).includes(front.port)) return { exposure: e, dropped: [] };
    const redirect = (e.redirect ?? []).filter((p) => p !== front.port);
    return { exposure: { mode: "public", ip: e.ip, ...(redirect.length ? { redirect } : {}) }, dropped: [front.port] };
  }
  if (front.address !== e.ip) return { exposure: e, dropped: [] };
  // The redirect site's port is published on the tailnet address too: a front door on it would take the socket from Caddy.
  if ((e.apps ?? []).some((a, i) => appSitePort(a, i) === front.port)) return { exposure: e, dropped: [front.port] };
  if (!keptPorts(e).includes(front.port)) return { exposure: e, dropped: [] };
  const { port: board, redirect: was, ...rest } = e;
  const port = board === front.port ? undefined : board;
  const redirect = (was ?? []).filter((p) => p !== front.port);
  return { exposure: { ...rest, ...(port !== undefined ? { port } : {}), ...(redirect.length ? { redirect } : {}) }, dropped: [front.port] };
}

/** On a LAN or a tailnet each app's door is a name of its own that resolves to the host's address there (the gate tells apps apart by
 * name), served over plain http on the apps' port: no certificate can be had for a private address. */
const privateAppOrigin = (ip: string) => `http://{app}.${ip.replaceAll(".", "-")}.sslip.io:${APPS_PORT}`;

/** The origin template the kernel names app doors by (`{app}` is the app's name): one host per app in every mode. */
export function appOriginOf(e: Exposure): string {
  switch (e.mode) {
    case "local":
      return e.lan ? privateAppOrigin(e.ip) : `http://{app}.localhost:${APPS_PORT}`;
    case "public":
      return `https://{app}.${e.ip.replaceAll(".", "-")}.sslip.io`;
    case "cloudflare":
      return `https://{app}.${e.domain}`;
    case "tailscale":
      return privateAppOrigin(e.ip);
  }
}

/** A trusted web service's own address in this exposure, or none where it has no site (local: its own loopback port). */
function trustedOrigin(t: TrustedWeb, e: Exposure): string | undefined {
  switch (e.mode) {
    case "public":
      return `https://${e.ip}:${t.port}`;
    case "tailscale":
      return `https://${e.name}:${t.port}`;
    case "cloudflare":
      return `https://${t.label}.${e.domain}`;
    case "local":
      return undefined;
  }
}

/** The module door's origin (a module's own web app, for AidenHQ admins: Primer), or none where a mode has no door (a LAN board is not on loopback). */
function doorOriginOf(e: Exposure): string | undefined {
  switch (e.mode) {
    case "local":
      return e.lan ? undefined : `http://localhost:${APPS_PORT}`;
    case "public":
      return `https://${e.ip}:${DOOR_PORT}`;
    case "tailscale":
      return `https://${e.name}:${DOOR_PORT}`;
    case "cloudflare":
      return `https://door.${e.domain}`;
  }
}

export type Service = Record<string, unknown>;
// journald keeps a container's log past a recreate (an update recreates the kernel): `journalctl CONTAINER_NAME=aidenhq-kernel-1`;
// `docker logs` still reads the current container.
const log = { driver: "journald" };

const GIB = 2 ** 30;
const MAX_CONNECTIONS = 100;
const PARALLEL_WORKERS = 8;
// A query's plan nodes that each hold up to work_mem at once (a sort under a hash join under a group).
const NODES = 3;

/**
 * Postgres's settings from the host's RAM and the size of the filesystem holding its data. Memory is pgtune's "mixed" profile
 * (github.com/le0pard/pgtune), buffers never below Postgres's defaults, and work_mem is the RAM left after shared buffers split
 * across every connection and parallel worker and 3 plan nodes each, halved. pg_stat_statements is preloaded; JIT is off (it pays
 * only for long analytic queries, and compiled most of this database's time away); full-page images compress with lz4;
 * track_io_timing makes I/O waits visible in pg_stat_statements. Checkpoints spread over 15 minutes, with WAL allowed to grow to
 * min(8 GiB, 5% of the disk, 10% of what the upgrade reserve leaves), or the defaults when that is under 2 GiB. Every value is
 * derived from totals, never free space, so a render is the same until the host changes and never recreates Postgres by itself.
 * Without the RAM (a test render) only the preload is set.
 */
function postgresArgs(memoryBytes?: number, dataBytes?: number): string[] {
  const args = ["postgres", "-c", "shared_preload_libraries=pg_stat_statements"];
  if (!memoryBytes) return args;
  const mb = Math.floor(memoryBytes / 2 ** 20);
  const shared = Math.max(128, Math.floor(mb / 4));
  const work = Math.max(4, Math.floor((mb - shared) / ((MAX_CONNECTIONS + PARALLEL_WORKERS) * NODES) / 2));
  const settings: Record<string, string> = {
    shared_buffers: `${shared}MB`,
    effective_cache_size: `${Math.floor((mb * 3) / 4)}MB`,
    maintenance_work_mem: `${Math.min(2048, Math.max(64, Math.floor(mb / 16)))}MB`,
    work_mem: `${work}MB`,
    jit: "off",
    wal_compression: "lz4",
    track_io_timing: "on",
  };
  if (dataBytes) {
    const wal = Math.min(8 * GIB, dataBytes * 0.05, (dataBytes - reserveBytes(dataBytes)) * 0.1);
    if (wal >= 2 * GIB) {
      settings.max_wal_size = `${Math.floor(wal / 2 ** 20)}MB`;
      settings.checkpoint_timeout = "15min";
    }
  }
  return [...args, ...Object.entries(settings).flatMap(([k, v]) => ["-c", `${k}=${v}`])];
}

// A foreign-runtime module's compose fragment (voice, a TDLib session): the only module code the updater runs. It joins only the
// internal network, asks for no privilege, and keeps its state in Docker named volumes (`<volume>:<absolute path in the container>`):
// a named volume has no host path a module could redirect with a symlink, unlike a bind mount.
const Foreign = z.strictObject({
  image: z.string(),
  // A foreign-runtime adapter (Telegram, WhatsApp): `adapter` is the kernel's transport service name (its bearer file is named after
  // it) and `secrets` the vault files it reads. The updater, never the fragment, sets its environment and mounts only those files.
  // `legacy`: where the legacy install kept this adapter's session (`dir` under its data directory, the `copy` entries inside it), which a
  // cutover carries into the adapter's `/data` so the owner pairs nothing again (cutover-core `carryAdapters`).
  adapter: z.strictObject({
    service: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    secrets: z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)).default([]),
    generated: z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/)).default([]),
    // The variables the module's `adapter_env` may set in the container (its settings' values, pushed by the kernel): nothing else is taken from the push.
    env: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).default([]),
    legacy: z.strictObject({ dir: z.string().regex(/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/), copy: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/)).min(1) }).optional(),
  }).optional(),
  service: z.strictObject({
    command: z.array(z.string()).optional(),
    volumes: z.array(z.string()).optional(),
  }),
});
/** The adapters a release ships, by module: what the cutover carries from legacy and the compose service it lands in. */
export function adaptersOf(m: CoreManifest): { module: string; image: string; service: string; secrets: string[]; generated: string[]; env: string[]; legacy?: { dir: string; copy: string[] } | undefined }[] {
  const out: ReturnType<typeof adaptersOf> = [];
  for (const [module, raw] of Object.entries(m.foreign).sort(([a], [b]) => a.localeCompare(b))) {
    const f = Foreign.safeParse(raw);
    if (f.success && f.data.adapter) out.push({ module, image: f.data.image, ...f.data.adapter });
  }
  return out;
}
/** The named volume compose creates for an adapter module's `/data`. */
export const adapterVolume = (module: string) => `${PROJECT}_${module}-data`;
const VOLUME = /^([a-z][a-z0-9-]{0,40}):(\/[A-Za-z0-9._/-]*)(:ro)?$/;

/** Where the kernel's vault holds a secret the owner pastes for a module: the adapter's mount of it. A copy of
 *  `moduleSecretName` (modhost/module-secrets.ts, the name's owner): the updater can't import modhost. */
const pastedPath = (module: string, secret: string) => `secrets/${module}/${secret}`;

/** What `aidenhq provision` must create before `up`: the gate's files (a release with a gate image) and each enabled adapter's service. */
export function provisionPlan(m: CoreManifest, foreignEnabled: string[]): { gate: boolean; adapters: string[]; generated: string[]; empty: string[]; shared: string[]; identity: boolean } {
  // `service:pasted,pasted:generated,generated`: the pasted ones are the adapter's credential files (created empty until the owner pastes them), the generated ones keys it needs and the owner never types (a TDLib key).
  const adapters: string[] = [];
  for (const name of foreignEnabled) {
    const f = Foreign.safeParse(m.foreign[name]);
    // The pasted ones are the vault's `secrets/<module>/<name>` (where the board's paste writes them), the generated ones flat.
    if (f.success && f.data.adapter) adapters.push(`${f.data.adapter.service}:${f.data.adapter.secrets.map((s) => pastedPath(name, s)).join(",")}:${f.data.adapter.generated.join(",")}`);
  }
  // A module's own services: the vault files they read that are made rather than pasted (random keys, or empty until a later step
  // fills them), and the gate's public keys when one of them reads those.
  const generated = new Set<string>();
  const empty = new Set<string>();
  const shared = new Set<string>();
  for (const name of foreignEnabled.filter((n) => isModuleServices(m.foreign[n]))) {
    const files = vaultFiles(m, name);
    for (const f of files.generated) generated.add(f);
    for (const f of files.empty) empty.add(f);
    for (const f of files.shared) shared.add(f);
  }
  // The gate's public keys are made from its private key (and the gate's own files with them), never generated or left empty.
  const identity = shared.delete("identity/keys.json");
  generated.delete("identity/keys.json");
  empty.delete("identity/keys.json");
  return { gate: Boolean(m.images.gate) || identity, adapters: adapters.sort(), generated: [...generated].sort(), empty: [...empty].sort(), shared: [...shared].sort(), identity };
}

function foreignService(m: CoreManifest, name: string, paths: Paths, workspace: string | undefined, pushed: Record<string, string> = {}): { service: Service; volumes: string[] } {
  const f = Foreign.safeParse(m.foreign[name]);
  if (!f.success) throw new Error(`foreign module ${name} has no valid service in ${m.release}: ${f.error.issues[0]?.message ?? "unknown shape"}`);
  const image = m.images[f.data.image];
  if (!image) throw new Error(`foreign module ${name} names image ${f.data.image}, which ${m.release} does not pin`);
  const named: string[] = [];
  const volumes = (f.data.service.volumes ?? []).map((v) => {
    const parsed = VOLUME.exec(v);
    if (!parsed || parsed[2]?.split("/").some((c) => c === ".." || c === ".")) throw new Error(`foreign module ${name} mounts ${v}: only a named volume (<name>:<absolute path>) is allowed, never a host path`);
    const volume = `${name}-${parsed[1]}`;
    named.push(volume);
    return `${volume}:${parsed[2]}${parsed[3] ?? ""}`;
  });
  const a = f.data.adapter;
  // An adapter's own credentials are named for its module; the kernel's private send key and every other credential are not mountable.
  for (const secret of [...(a?.secrets ?? []), ...(a?.generated ?? [])]) if (!secret.startsWith(`${name}_`)) throw new Error(`adapter module ${name} asks for ${secret}: an adapter may mount only files named ${name}_*`);
  if (a && !workspace) throw new Error(`adapter module ${name} needs the install's workspace id, which the database does not have yet`);
  // The adapter's files: its own bearer and the kernel's public send key (made by `aidenhq provision` before `up`), plus the secrets
  // its manifest names, each a single read-only file; the vault's other files never reach it.
  // Each pasted secret is mounted from where the kernel writes it (`secrets/<module>/<name>`), under its own name.
  const files: [string, string][] = a ? [[`adapter_${a.service}_key`, `adapter_${a.service}_key`], ["send_auth_key.pub", "send_auth_key.pub"], ...a.secrets.map((x): [string, string] => [pastedPath(name, x), x]), ...a.generated.map((x): [string, string] => [x, x])] : [];
  if (a) {
    for (const [from, as] of files) volumes.push(`${paths.secrets}/${from}:/run/secrets/${as}:ro`);
    volumes.push(`${name}-data:/data`);
    named.push(`${name}-data`);
  }
  const settled = Object.fromEntries((a?.env ?? []).map((k) => [k, pushed[k] ?? ""]));
  const adapter = a ? { environment: { ...settled, WORKSPACE: workspace, SERVICE: a.service, SECRETS_DIR: "/run/secrets", DATA_DIR: "/data" } } : {};
  return {
    service: { image, ...f.data.service, ...(volumes.length ? { volumes } : {}), ...adapter, restart: "unless-stopped", networks: a ? { internal: { aliases: [a.service] } } : ["internal"], logging: log },
    volumes: named,
  };
}

function caddy(m: CoreManifest, e: Exposure, paths: Paths, door: boolean, caddyfile?: string, web: TrustedWeb[] = []): Service {
  const loop = (port: number) => `127.0.0.1:${port}:${port}`;
  const ports = [loop(BOARD_PORT), loop(APPS_PORT)];
  // A LAN or tailnet client reaches the apps' doors on the apps' port at the host's address there, a site of its own inside Caddy
  // (the loopback 3130 keeps the updater's probe header; this one never does).
  if (e.mode === "local" && e.lan) ports.splice(1, 0, `${e.ip}:${BOARD_PORT}:${BOARD_PORT}`, `${e.ip}:${APPS_PORT}:${APPS_OUTSIDE_PORT}`);
  // The old apps-node URLs' redirect sites are on the tailnet address, not loopback: the apps node may not reach loopback (apps-node.ts).
  if (e.mode === "tailscale") ports.push(`${e.ip}:${APPS_PORT}:${APPS_OUTSIDE_PORT}`, ...(e.apps ?? []).map((a, i) => `${e.ip}:${appSitePort(a, i)}:${appSitePort(a, i)}`));
  if (e.mode === "public") ports.push("443:443", ...(door ? [`${DOOR_PORT}:${DOOR_PORT}`] : []), ...keptPorts(e).map((p) => `${p}:${p}`), ...web.map((t) => `${t.port}:${t.port}`));
  if (e.mode === "tailscale") ports.push(`${e.ip}:443:443`, ...(door ? [`${e.ip}:${DOOR_PORT}:${DOOR_PORT}`] : []), ...keptPorts(e).map((p) => `${e.ip}:${p}:${p}`), ...web.map((t) => `${e.ip}:${t.port}:${t.port}`));
  const volumes = [`${paths.opt}/Caddyfile:/etc/caddy/Caddyfile:ro`, `${paths.data}/caddy:/data`];
  if (e.mode === "tailscale") volumes.push("/var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock");
  // The Caddyfile's digest is a label: Caddy reads its file once, so a changed file must change the service for compose to recreate it.
  return { image: m.images.caddy, restart: "unless-stopped", depends_on: ["kernel"], ports, volumes, networks: ["internal", ...web.map((t) => moduleNetwork(t.module))], ...(caddyfile ? { labels: { "aidenhq.caddyfile": caddyfile } } : {}), logging: log };
}

/** The compose file for one release and one exposure. `web` names the trusted web services Caddy fronts (trusted-web.ts); default: those in `foreignEnabled`. `foreignEnabled` and `foreignEnv` are what the kernel's `PUT /config` lists (for a module's own services, `foreignEnv` holds its settings' values by key). */
export function planCompose(m: CoreManifest, e: Exposure, o: { launcher: boolean; /** A module door exists: 8447 is published only then. */ moduleDoor?: boolean; /** The sha256 of the board Caddy's file, and of the front door's: each a label on its service. */ caddyfile?: string; frontCaddyfile?: string; foreignEnabled?: string[]; foreignEnv?: Record<string, Record<string, string>>; workspace?: string; front?: Front; /** The local and third-party modules' own containers the kernel sent, and whether this host has runsc (their runtime). */ moduleServices?: ModuleServiceSpec[]; /** The trusted web services Caddy fronts. */ web?: TrustedWeb[]; runsc?: boolean; /** The host's RAM and the size of the filesystem holding the install's data: Postgres's settings follow them. */ memoryBytes?: number; dataBytes?: number }, paths: Paths = Paths): ComposeDoc {
  if (o.front && withoutFront(e, o.front).dropped.length) throw new Error(`app_front ${o.front.address}:${o.front.port} is an address the board or an old app URL's redirect publishes: choose another port`);
  // Only a release that defines the module's network can be reached over it.
  const web = (o.web ?? trustedOf(o.foreignEnabled)).filter((t) => isModuleServices(m.foreign[t.module]));
  const services: Record<string, Service> = {
    postgres: {
      image: m.images.postgres,
      command: postgresArgs(o.memoryBytes, o.dataBytes),
      // Parallel queries share memory through /dev/shm; Docker's 64 MB default fails them once work_mem grows.
      shm_size: "1g",
      restart: "unless-stopped",
      // A fast shutdown writes a checkpoint first: with large shared buffers it can outlast Docker's 10 s default, and a SIGKILL then
      // costs a crash recovery on every recreate (seen at 28 s on a 62 GB host).
      stop_grace_period: "120s",
      env_file: [`${paths.opt}/postgres.env`],
      volumes: [`${paths.data}/postgres:/var/lib/postgresql`],
      healthcheck: { test: ["CMD-SHELL", 'pg_isready -h 127.0.0.1 -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"'], interval: "2s", timeout: "3s", retries: 30 },
      networks: ["internal"],
      logging: log,
    },
    kernel: {
      image: m.images.aidenhq,
      command: ["kernel"],
      // An init reaps what the kernel's watchdog restarts leave behind (a killed kernel's workers are reparented to PID 1).
      init: true,
      restart: "unless-stopped",
      stop_grace_period: "30s",
      user: `${UID}:${UID}`,
      depends_on: { postgres: { condition: "service_healthy" } },
      env_file: [`${paths.opt}/kernel.env`],
      environment: { AIDENHQ_RELEASE: m.release, AIDENHQ_SECRETS: paths.secrets, AIDENHQ_MASTER_KEY_FILE: masterKeyFile(paths), AIDENHQ_RUN_DIR: "/run/kernel", AIDENHQ_PORT: String(KERNEL_PORT), AIDENHQ_HOST: "0.0.0.0", AIDENHQ_BOARD_ORIGIN: originOf(e), AIDENHQ_DATA_DIR: `${paths.data}/kernel`, AIDENHQ_APP_ORIGIN: appOriginOf(e), ...(doorOriginOf(e) ? { AIDENHQ_DOOR_ORIGIN: doorOriginOf(e) } : {}), ...(o.launcher && m.images.computer ? { AIDENHQ_COMPUTER_IMAGE: m.images.computer, AIDENHQ_LAUNCHER_URL: `http://${BOX_GATEWAY}:${LAUNCHER_CONTROL_PORT}`, AIDENHQ_LAUNCHER_BOX_URL: `http://${BOX_GATEWAY}:8200`, AIDENHQ_LAUNCHER_KEY_FILE: "/run/launcher/key" } : {}) },
      // The container files, the master key and the updater's socket directory are the kernel process's alone: the worker's sandbox binds none.
      volumes: [`${paths.secrets}:${paths.secrets}`, `${masterKeyFile(paths)}:${masterKeyFile(paths)}:ro`, `${paths.run}/updater:${paths.run}/updater`, `${paths.data}/kernel:${paths.data}/kernel`, ...(o.launcher && m.images.computer ? [`${paths.data}/launcher/key:/run/launcher/key:ro`] : [])],
      tmpfs: ["/run/kernel:uid=10001,gid=10001,mode=0700"],
      // What bubblewrap needs to build a worker's namespaces and a fresh /proc under Docker: a profile that allows `userns`, `mount`
      // and `pivot_root`, a seccomp profile that allows the namespace and mount calls, and an unmasked /proc. No added capability.
      security_opt: ["apparmor=aidenhq-kernel", `seccomp=${paths.opt}/kernel-seccomp.json`, "systempaths=unconfined"],
      networks: ["internal"],
      logging: log,
    },
    caddy: caddy(m, e, paths, o.moduleDoor ?? false, o.caddyfile, web),
  };
  // The apps gate is its own official container: no privilege, no Docker socket, no volume; its two secrets are single read-only
  // files from the vault (made by `aidenhq provision` before `up`). A release that ships no gate image has no apps.
  if (m.images.gate) {
    services.gate = {
      image: m.images.gate,
      restart: "unless-stopped",
      user: `${UID}:${UID}`,
      depends_on: ["kernel"],
      environment: { GATE_KERNEL_URL: `http://kernel:${KERNEL_PORT}`, GATE_POOL: APP_POOL, GATE_SECRET_FILE: "/run/secrets/gate_secret", GATE_KEY_FILE: "/run/secrets/gate_key" },
      volumes: [`${paths.secrets}/gate/secret:/run/secrets/gate_secret:ro`, `${paths.secrets}/identity/gate.pem:/run/secrets/gate_key:ro`],
      networks: ["internal"],
      logging: log,
    };
  }
  // A front door (app_front) reaches the gate on the tailnet address it names, in every mode, through its own Caddy on the host's
  // network (caddy.ts renderFrontCaddy): an address it can't bind stops only that Caddy, which restarts until it can.
  if (o.front) {
    services.front = {
      image: m.images.caddy,
      restart: "unless-stopped",
      depends_on: ["caddy"],
      network_mode: "host",
      // The address it binds is in its own file: named here too, so compose recreates it whenever that changes.
      labels: { "aidenhq.front": `${o.front.address}:${o.front.port}`, ...(o.frontCaddyfile ? { "aidenhq.caddyfile": o.frontCaddyfile } : {}) },
      volumes: [`${paths.opt}/Caddyfile.front:/etc/caddy/Caddyfile:ro`],
      logging: log,
    };
  }
  if (e.mode === "cloudflare") {
    services.cloudflared = {
      image: m.images.cloudflared,
      command: ["tunnel", "--no-autoupdate", "--config", "/etc/cloudflared/config.yml", "run"],
      restart: "unless-stopped",
      depends_on: ["caddy"],
      volumes: [`${paths.opt}/cloudflared:/etc/cloudflared:ro`],
      networks: ["internal"],
      logging: log,
    };
  }
  if (o.launcher) {
    // The only service that mounts the Docker socket. It runs on the host network and binds its box listener on the computers
    // network's gateway address (computer-net.sh's one allow); its control listener stays on loopback.
    services.launcher = {
      image: m.images.aidenhq,
      command: ["launcher"],
      restart: "unless-stopped",
      stop_grace_period: "30s",
      network_mode: "host",
      user: "0:0",
      environment: {
        LAUNCHER_LISTEN: `${BOX_GATEWAY}:${LAUNCHER_CONTROL_PORT}`,
        LAUNCHER_BOX_LISTEN: `${BOX_GATEWAY}:8200`,
        LAUNCHER_STATE: `${paths.data}/launcher`,
        LAUNCHER_KEY_FILE: `${paths.data}/launcher/key`,
        // The host's package scan leaves out the install's own folders (its data holds the secrets and dumps).
        LAUNCHER_HOST_SKIP: [paths.opt, paths.data, paths.run].join(","),
        // The release's own images: a security scan covers them only where the install may push to the product source.
        LAUNCHER_PRODUCT_IMAGES: Object.values(m.images).join(","),
        LAUNCHER_COMPOSE_PROJECT: PROJECT,
        KERNEL_URL: `http://127.0.0.1:${BOARD_PORT}`,
        // The apps' networks join the gate and Postgres by container name; the pool is the one the gate also reads.
        LAUNCHER_APP_MEMBERS: `gate=${GATE_CONTAINER},postgres=${POSTGRES_CONTAINER}`,
        LAUNCHER_APP_POOL: APP_POOL,
        ...(m.images.computer ? { LAUNCHER_CLAUDE_IMAGE: m.images.computer } : {}),
        // The CI runners' image (core/modules/ci/runner): the launcher runs it on the CI network computer-net.sh makes.
        ...(m.images[CI_RUNNER_IMAGE] ? { LAUNCHER_CI_RUNNER_IMAGE: m.images[CI_RUNNER_IMAGE], LAUNCHER_CI_FIREWALL: `${paths.run}/firewall/ci` } : {}),
      },
      // The CI firewall's marker (host.ts networkUp), read-only: a runner starts only while the rule is in place this boot.
      volumes: ["/var/run/docker.sock:/var/run/docker.sock", `${paths.data}/launcher:${paths.data}/launcher`, ...(m.images[CI_RUNNER_IMAGE] ? [`${paths.run}/firewall:${paths.run}/firewall:ro`] : [])],
      logging: log,
    };
  }
  const named: Record<string, Record<string, never>> = {};
  const networks: Record<string, Record<string, string>> = { internal: {} };
  for (const name of [...(o.foreignEnabled ?? [])].sort()) {
    if (name in services || RESERVED.has(name)) throw new Error(`foreign module ${name} would replace the release's own service ${name}`);
    if (isModuleServices(m.foreign[name])) {
      // A trusted service's links name the address it is reached at, whatever the owner typed (it follows the exposure).
      const site = TRUSTED_WEB.find((t) => t.module === name);
      const own = site ? trustedOrigin(site, e) : undefined;
      const r = renderModuleServices(m, name, { ...(o.foreignEnv?.[name] ?? {}), [DOOR_SETTING]: doorOriginOf(e) ?? originOf(e), ...(site && own ? { [site.rootUrlSetting]: own } : {}) }, paths, log);
      for (const [k, svc] of Object.entries(r.services)) {
        if (k in services || RESERVED.has(k)) throw new Error(`foreign module ${name}'s service ${k} would replace the release's own service ${k}`);
        services[k] = svc;
      }
      for (const v of r.volumes) named[v] = {};
      continue;
    }
    const f = foreignService(m, name, paths, o.workspace, o.foreignEnv?.[name]);
    services[name] = f.service;
    for (const v of f.volumes) named[v] = {};
  }
  // A local or third-party module's own containers: the kernel's specs, placed by one rule. Their networks are not the kernel's in this
  // file (attaching it here would recreate the kernel in the middle of its own push): the host joins it after `up` (host.ts).
  const placed = placeModuleServices(o.moduleServices ?? [], { paths, runsc: o.runsc ?? false, log });
  for (const [k, svc] of Object.entries(placed.services)) {
    if (k in services || RESERVED.has(k)) throw new Error(`module service ${k} would replace the release's own service ${k}`);
    services[k] = svc;
  }
  for (const n of placed.networks) networks[n] = { name: n };
  // The kernel is on every module network the release defines, used or not, so switching a module on or off never recreates it:
  // there a module's services answer, and only there, to the address `services.call` derives.
  const moduleNets = Object.keys(m.foreign).filter((n) => isModuleServices(m.foreign[n])).sort().map(moduleNetwork);
  for (const n of moduleNets) networks[n] = {};
  if (moduleNets.length) services.kernel = { ...services.kernel, networks: ["internal", ...moduleNets] };
  // The gate is on them too, to reach the one service the module door serves (Primer's server): it answers there to its derived name.
  if (moduleNets.length && services.gate) services.gate = { ...services.gate, networks: ["internal", ...moduleNets] };
  return { name: PROJECT, services, networks, ...(Object.keys(named).length ? { volumes: named } : {}) };
}

/** The compose document `planCompose` derives: the one topology a release runs, which hosted renders as Kubernetes objects instead. */
export type ComposeDoc = { name: string; services: Record<string, Service>; networks: Record<string, Record<string, string>>; volumes?: Record<string, Record<string, never>> };
export type ComposeOpts = Parameters<typeof planCompose>[2];

/** The compose file for one release and one exposure (planCompose, written as JSON). */
export function renderCompose(m: CoreManifest, e: Exposure, o: ComposeOpts, paths: Paths = Paths): string {
  return `${HEADER}${JSON.stringify(planCompose(m, e, o, paths), null, 2)}\n`;
}
