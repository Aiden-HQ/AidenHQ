// An official module's own containers (monitoring's Prometheus and Grafana, Primer's server and database, voice's Whisper): the
// release's `foreign.<module>.services`, one entry per service the module's manifest declares. The release defines what a manifest
// cannot say (the vault files a service reads, its read-only host mounts, a loopback port) and the updater renders it; the kernel
// only switches the module on (`foreign_enabled`) and sends the values of the settings the entries name (`foreign_settings`).
// Each module gets its own network, which the kernel joins: there a service answers to its short name (Prometheus scrapes
// `node-exporter:9100`) and to `serviceName(module, service)`, the address the kernel's `services.call` derives.
import { availableParallelism } from "node:os";
import { z } from "zod";
import { ModuleServiceSpec, placement, serviceName, serviceTokenFile } from "../kinds/index.ts";
import type { CoreManifest } from "./decide.ts";

type Paths = { secrets: string; data: string };
// The vault's files belong to the user the release's images run as (compose's UID).
const VAULT_GID = 10001;
type Service = Record<string, unknown>;
/** Docker refuses to start a container that may use more processors than the host has. */
const cpusOf = (limit: number) => Math.min(limit, availableParallelism());

const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SETTING = /^[a-z][a-z0-9_]{0,63}$/;
// A vault file a service reads: a flat name, or `identity/keys.json` (the gate's public keys, which every shared service may read).
const VAULT_FILE = /^(?:[a-z][a-z0-9_]{0,63}|identity\/keys\.json)$/;
const MOUNT_AS = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
// `<volume>:<absolute path>[:ro]`: a Docker named volume, never a host path a module could redirect with a symlink.
const VOLUME = /^([a-z][a-z0-9-]{0,40}):(\/[A-Za-z0-9._/-]*)(:ro)?$/;
// A read-only host path (node-exporter's `/`, cAdvisor's `/sys`): the release's own, never writable.
const HOST_MOUNT = /^(\/[A-Za-z0-9._/-]*):(\/[A-Za-z0-9._/-]*):ro(,rslave)?$/;
const noDots = (p: string) => !p.split("/").some((c) => c === ".." || c === ".");
const SETTING_REF = /\$\{settings\.([a-z][a-z0-9_]{0,63})\}/g;

const Svc = z.strictObject({
  // A key of the release's `images`.
  image: z.string(),
  entrypoint: z.array(z.string()).optional(),
  command: z.array(z.string()).optional(),
  // Literals, or `${settings.<key>}`: the value the kernel sends for that key, else empty.
  env: z.record(z.string().regex(ENV_NAME), z.string()).optional(),
  // The settings that must hold for this service to run (`primer_mode: self-host`), or a list of clauses any of which runs it; a missing value never matches.
  when: z.union([z.record(z.string().regex(SETTING), z.string()), z.array(z.record(z.string().regex(SETTING), z.string())).min(1)]).optional(),
  // `uid:gid`; without it the image's own user, which owns the image's folders a named volume starts from.
  user: z.string().regex(/^\d{1,6}:\d{1,6}$/).optional(),
  // Every service runs with a read-only root and a small /tmp unless it says otherwise (a database's entrypoint writes its run dir).
  read_only: z.boolean().optional(),
  tmp: z.string().regex(/^[1-9][0-9]{0,4}m$/).optional(),
  // /dev/shm, where Docker's 64 MB is too little (a browser's renderers share memory through it).
  shm: z.string().regex(/^[1-9][0-9]{0,4}m$/).optional(),
  // The service runs what nobody vetted (web pages): only under gVisor, on a network of its own (this bridge and /24) whose host
  // rule lets it reach the internet and nothing private, and lets only the kernel connect in (launcher/computer-net.sh). The
  // updater starts it, once that rule is in place; Docker never does (restart "no").
  isolated: z.strictObject({ bridge: z.string().regex(/^ahq-[a-z0-9-]{1,11}$/), subnet: z.string().regex(/^10\.231\.\d{1,3}\.0\/24$/) }).optional(),
  // A bearer made per install, at /run/secrets/credential: the kernel's (modhost `serviceCredential`) is the same vault secret.
  credential: z.literal(true).optional(),
  volumes: z.array(z.string()).optional(),
  host_mounts: z.array(z.string()).optional(),
  // Vault files, each one read-only file at /run/secrets/<name> (`<file>` or `<file>=<name>`).
  secrets: z.array(z.string()).optional(),
  // A loopback port on this host (Grafana's 3131): never a public one.
  publish: z.string().regex(/^127\.0\.0\.1:\d{2,5}:\d{2,5}$/).optional(),
  healthcheck: z.strictObject({ test: z.array(z.string()).min(1), interval: z.string().optional(), timeout: z.string().optional(), retries: z.number().int().positive().optional() }).optional(),
  depends_on: z.array(z.string().regex(NAME)).optional(),
  limits: z.strictObject({ memory: z.string().regex(/^[1-9][0-9]{0,5}[mg]$/), cpus: z.number().positive().max(64), pids: z.number().int().min(16).max(32768).optional() }),
  // Its weight when processors are short, against 1024 for every other container: a live call can't wait, a background job can.
  cpu_shares: z.number().int().min(2).max(262_144).optional(),
});
const ModuleServices = z.strictObject({
  services: z.record(z.string().regex(NAME), Svc).refine((s) => Object.keys(s).length > 0, "a module with services names at least one"),
  // Vault files `aidenhq provision` makes before `up` when absent: random keys the module never asks the owner for, and empty files
  // a later step fills (a token minted after the cutover) so the single-file mount exists.
  generated: z.array(z.string().regex(VAULT_FILE)).default([]),
  empty: z.array(z.string().regex(VAULT_FILE)).default([]),
  // The user that owns a named volume's root, for an image whose user does not own the mount point (Primer's server writes /data/blobs
  // as 1000): set when the updater first makes the volume.
  owners: z.record(z.string().regex(NAME), z.string().regex(/^\d{1,6}:\d{1,6}$/)).default({}),
  // Accepted and ignored: a revert renders an older release's manifest, which still carries the retired cutover's `legacy`
  // stanza, through this strict schema, and an entry that fails to parse is skipped silently (the module would be lost).
  legacy: z.unknown().optional(),
});
type ModuleServices = z.infer<typeof ModuleServices>;

/** A release `foreign` entry written as a module's services (the other form is one adapter container). */
export const isModuleServices = (raw: unknown): boolean => typeof raw === "object" && raw !== null && "services" in raw;

/** Every image key a foreign module names (`foreign.<m>.image`, `foreign.<m>.services.<s>.image`). */
export function foreignImages(foreign: Record<string, unknown>): string[] {
  const entry = z.looseObject({ image: z.string().optional(), services: z.record(z.string(), z.looseObject({ image: z.string() })).optional() });
  return Object.values(foreign).flatMap((raw) => {
    const m = entry.safeParse(raw).data;
    return m ? [...(m.image ? [m.image] : []), ...Object.values(m.services ?? {}).map((s) => s.image)] : [];
  });
}

/** The release's images this install runs: every one but those only its switched-off modules name. One rule for the update's disk
 * check, its pull and a module switched on between updates. */
export function neededImages(m: CoreManifest, enabled: string[]): string[] {
  const named = (keep: (module: string) => boolean) => new Set(foreignImages(Object.fromEntries(Object.entries(m.foreign).filter(([n]) => keep(n)))));
  const on = named((n) => enabled.includes(n));
  const off = named((n) => !enabled.includes(n));
  return Object.entries(m.images).filter(([k]) => on.has(k) || !off.has(k)).map(([, v]) => v);
}

/** The module's services entry, checked; throws with the release and module named. */
function moduleServicesOf(m: CoreManifest, module: string): ModuleServices {
  const f = ModuleServices.safeParse(m.foreign[module]);
  if (!f.success) throw new Error(`foreign module ${module} has no valid services in ${m.release}: ${f.error.issues[0]?.path.join(".") ?? ""} ${f.error.issues[0]?.message ?? "unknown shape"}`);
  return f.data;
}

/** The compose name of a module's network and of one named volume. Never the old install's key for it (`mod-<module>`): the two installs
 * share the compose project while a cutover runs, compose matches a project's networks by key, and on a shared key the held
 * kernel's `up` would remove legacy's network as if renamed (failing on one in use, deleting an idle one). */
export const moduleNetwork = (module: string) => `module-${module}`;
export const moduleVolume = (module: string, volume: string) => `${module}-${volume}`;

/** Every isolated service's network starts so: the kernel joins each that exists (host.ts `joinModuleNetworks`). */
export const ISOLATED_NETWORK = "aidenhq-isolated-";

/** One isolated service that should run: its compose name, its network and what computer-net.sh is told to make of it. */
export type Isolated = { module: string; service: string; name: string; network: string; table: string; bridge: string; subnet: string; gateway: string; address: string };

function isolatedOf(module: string, service: string, spec: { bridge: string; subnet: string }): Isolated {
  const at = (last: number) => spec.subnet.replace(/\.0\/24$/, `.${last}`);
  const id = `${module}-${service}`;
  return { module, service, name: id, network: `${ISOLATED_NETWORK}${id}`, table: `aidenhq_isolated_${id.replaceAll("-", "_")}`, bridge: spec.bridge, subnet: spec.subnet, gateway: at(1), address: at(2) };
}

/** The isolated services of the enabled modules whose `when` holds. */
export function isolatedServices(m: CoreManifest, enabled: string[], settings: Record<string, Record<string, string>> = {}): Isolated[] {
  return enabled
    .filter((n) => isModuleServices(m.foreign[n]))
    .flatMap((module) => Object.entries(moduleServicesOf(m, module).services).flatMap(([service, s]) => (s.isolated && runs(s, settings[module] ?? {}) ? [isolatedOf(module, service, s.isolated)] : [])))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether the release puts some service of the module on the module's own network, which the kernel and the gate are on. */
export const hasModuleNetwork = (raw: unknown): boolean => {
  const f = ModuleServices.safeParse(raw);
  return f.success && Object.values(f.data.services).some((s) => !s.isolated);
};

// A module's vault files are its own: named for the module or for one of its services (monitoring's Grafana reads `grafana_*`), or
// the gate's public keys. The kernel's keys, the gate's private key and every other module's credentials never reach it.
function ownFile(module: string, services: string[], file: string): boolean {
  if (file === "identity/keys.json") return true;
  return [module, ...services].some((p) => file.startsWith(`${p.replaceAll("-", "_")}_`));
}

/** A module's vault files, each checked against the naming rule before anything makes or opens one: the random keys `provision`
 * makes, the empty files, and every file a service mounts (`shared`, for the vault's group), the gate's public keys included. */
export function vaultFiles(m: CoreManifest, module: string): { generated: string[]; empty: string[]; shared: string[] } {
  const spec = moduleServicesOf(m, module);
  const names = Object.keys(spec.services);
  const credentials = Object.entries(spec.services).flatMap(([name, s]) => (s.credential ? [serviceTokenFile(module, name)] : []));
  const generated = [...spec.generated, ...credentials];
  const shared = [...Object.values(spec.services).flatMap((s) => (s.secrets ?? []).map((e) => e.split("=")[0] ?? "")), ...credentials];
  for (const f of [...generated, ...spec.empty, ...shared]) if (!VAULT_FILE.test(f) || !ownFile(module, names, f)) throw new Error(`module ${module} asks for vault file ${f}: a module reads only files named for it or its services`);
  return { generated, empty: spec.empty, shared };
}

// A value goes in as the kernel sent it: compose would read a `$` in it as its own interpolation, so each is doubled.
const resolve = (v: string, settings: Record<string, string>) => v.replace(SETTING_REF, (_m, key: string) => (settings[key] ?? "").replaceAll("$", "$$$$"));

/** Whether a service's `when` holds for the values the kernel sent. */
export const runs = (s: { when?: Record<string, string> | Record<string, string>[] | undefined }, settings: Record<string, string>) =>
  // A list's clauses: any one of them places the service.
  [s.when ?? {}].flat().some((clause) => Object.entries(clause).every(([k, v]) => settings[k] === v));

/**
 * The compose services, named volumes and networks for one enabled module: `<module>-<service>` each, on the module's network only
 * (an isolated one on its own), where they answer to their short name and to the kernel's derived address. `blocked` names the
 * isolated services this host cannot isolate: they are left out. Throws on anything a release may not ask.
 */
export function renderModuleServices(m: CoreManifest, module: string, settings: Record<string, string>, paths: Paths, log: unknown, blocked: readonly string[] = []): { services: Record<string, Service>; volumes: string[]; networks: Record<string, Record<string, string | boolean>> } {
  const spec = moduleServicesOf(m, module);
  const names = Object.keys(spec.services).sort();
  for (const f of [...spec.generated, ...spec.empty]) if (!ownFile(module, names, f)) throw new Error(`module ${module} asks for vault file ${f}: a module reads only files named for it or its services`);
  const network = moduleNetwork(module);
  const services: Record<string, Service> = {};
  const volumes = new Set<string>();
  const networks: Record<string, Record<string, string | boolean>> = {};
  const running = names.filter((n) => runs(spec.services[n] ?? {}, settings) && !blocked.includes(`${module}-${n}`));
  for (const name of running) {
    const s = spec.services[name];
    if (!s) continue;
    const at = `${module}/${name}`;
    const image = m.images[s.image];
    if (!image) throw new Error(`${at} names image ${s.image}, which ${m.release} does not pin`);
    const mounts: string[] = [];
    for (const v of s.volumes ?? []) {
      const p = VOLUME.exec(v);
      if (!p || !noDots(p[2] ?? "")) throw new Error(`${at} mounts ${v}: only a named volume (<name>:<absolute path>) is allowed, never a host path`);
      volumes.add(moduleVolume(module, p[1] ?? ""));
      mounts.push(`${moduleVolume(module, p[1] ?? "")}:${p[2]}${p[3] ?? ""}`);
    }
    for (const h of s.host_mounts ?? []) {
      const p = HOST_MOUNT.exec(h);
      if (!p || !noDots(p[1] ?? "") || !noDots(p[2] ?? "")) throw new Error(`${at} mounts ${h}: a host path is mounted read-only (<host path>:<path>:ro), never writable`);
      if (/^\/var\/run\/docker\.sock|^\/run\/docker\.sock|^\/var\/lib\/aidenhq/.test(p[1] ?? "")) throw new Error(`${at} mounts ${h}: the Docker socket and AidenHQ's own data are never a module's`);
      mounts.push(h);
    }
    for (const entry of s.secrets ?? []) {
      const [file = "", as = file.split("/").pop() ?? ""] = entry.split("=");
      if (!VAULT_FILE.test(file) || !MOUNT_AS.test(as) || !ownFile(module, names, file)) throw new Error(`${at} asks for vault file ${entry}: a module reads only files named for it or its services`);
      mounts.push(`${paths.secrets}/${file}:/run/secrets/${as}:ro`);
    }
    for (const d of s.depends_on ?? []) if (!running.includes(d)) throw new Error(`${at} depends on ${d}, which is not one of ${module}'s running services`);
    // A dependency with a health check is waited for until healthy (Primer's server migrates its database at start).
    const after = Object.fromEntries((s.depends_on ?? []).map((d) => [`${module}-${d}`, { condition: spec.services[d]?.healthcheck ? "service_healthy" : "service_started" }]));
    const env = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, resolve(v, settings)]));
    const isolated = s.isolated ? isolatedOf(module, name, s.isolated) : undefined;
    const aliases = { aliases: [name, serviceName(module, name)] };
    // The key names no network of an older release, so compose never takes one for the other renamed (moduleNetwork).
    const net = isolated ? `isolated-${isolated.name}` : network;
    networks[net] = isolated ? { external: true, name: isolated.network } : {};
    if (s.credential) mounts.push(`${paths.secrets}/${serviceTokenFile(module, name)}:/run/secrets/credential:ro`);
    // Docker's embedded resolver fails under gVisor, so it resolves through public ones (as placed services do).
    if (isolated) mounts.push(`${placedResolv(paths)}:/etc/resolv.conf:ro`);
    services[`${module}-${name}`] = {
      image,
      ...(isolated ? { runtime: "runsc", labels: { "aidenhq.isolated": "true" } } : {}),
      ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
      ...(s.command ? { command: s.command } : {}),
      ...(Object.keys(env).length ? { environment: env } : {}),
      ...(s.user ? { user: s.user } : {}),
      // The vault files it mounts are the vault group's (provision's `--shared`), whatever user the image runs as.
      ...(s.secrets?.length || s.credential ? { group_add: [String(VAULT_GID)] } : {}),
      ...(s.shm ? { shm_size: s.shm } : {}),
      read_only: s.read_only ?? true,
      tmpfs: [`/tmp:size=${s.tmp ?? "16m"}`],
      ...(mounts.length ? { volumes: mounts } : {}),
      ...(s.publish ? { ports: [s.publish] } : {}),
      ...(s.healthcheck ? { healthcheck: s.healthcheck } : {}),
      ...(s.depends_on?.length ? { depends_on: after } : {}),
      init: true,
      cap_drop: ["ALL"],
      // gVisor releases since 20261130 apply Docker's profile inside the sandbox, refusing a program's own sandbox (Chromium's).
      security_opt: ["no-new-privileges:true", ...(isolated ? ["seccomp=unconfined"] : [])],
      mem_limit: s.limits.memory,
      cpus: cpusOf(s.limits.cpus),
      ...(s.cpu_shares ? { cpu_shares: s.cpu_shares } : {}),
      pids_limit: s.limits.pids ?? 512,
      restart: isolated ? "no" : "unless-stopped",
      networks: { [net]: { ...aliases, ...(isolated ? { ipv4_address: isolated.address } : {}) } },
      logging: log,
    };
  }
  for (const v of [...Object.keys(spec.owners)]) if (!declared(spec).has(v)) throw new Error(`module ${module} names volume ${v}, which none of its services mounts`);
  return { services, volumes: [...volumes].sort(), networks };
}

/** Every named volume a module's services mount (its short names). */
function declared(spec: ModuleServices): Set<string> {
  const out = new Set<string>();
  for (const s of Object.values(spec.services)) for (const v of s.volumes ?? []) out.add(v.split(":")[0] ?? "");
  return out;
}

/** The volumes an enabled module's services need owned by a user other than root, as compose names them: made and owned before `up`. */
export function volumeOwners(m: CoreManifest, enabled: string[]): { volume: string; owner: string; module: string; name: string }[] {
  return enabled
    .filter((n) => isModuleServices(m.foreign[n]))
    .flatMap((module) => Object.entries(moduleServicesOf(m, module).owners).map(([name, owner]) => ({ volume: moduleVolume(module, name), owner, module, name })))
    .sort((a, b) => a.volume.localeCompare(b.volume));
}

// A local or third-party module's own container, as the kernel sends it (`ModuleServiceSpec`, `module_services` of the host-apply
// body). The kernel names no mount, socket, secret or network: this derives them all, so one rule places every such service.
const PLACED_DATA = "/data";
/** The network of a placed module's services, which the kernel joins after `up` (it is not a release network, so compose never attaches the kernel). */
const placedNetwork = (module: string) => `aidenhq-mod-${module}`;
/** The host folder a placed service's data lives in (its own, mounted at /data when the spec asks for a volume). */
const placedDir = (paths: { data: string }, module: string, service: string) => `${paths.data}/modules/${module}/${service}`;
/** The resolver file a runsc service mounts: docker's embedded resolver fails under gVisor, so it resolves through public ones (as the launcher's boxes do). */
export const placedResolv = (paths: { data: string }) => `${paths.data}/modules/resolv.conf`;
export const PLACED_RESOLV = "nameserver 1.1.1.1\nnameserver 8.8.8.8\n";
const dollars = (v: string) => v.replaceAll("$", "$$$$");

export type Placed = { services: Record<string, Service>; networks: string[]; dirs: string[]; /** Some service mounts the public resolver file. */ resolv: boolean; disabled: { module: string; service: string; reason: string }[] };

/**
 * The compose services for the placed specs, strictly checked again here (never trusted from the socket): the container is
 * `serviceName` (the kernel's address for it) on the module's own network, with the runtime `placement` gives it, the owner's limits,
 * no socket, vault or secret, and its one data folder when asked. A third-party service on a host without runsc is `disabled`
 * with the fix, not placed. Throws on a repeated service.
 */
export function placeModuleServices(raw: unknown[], o: { paths: { data: string }; runsc: boolean; log: unknown }): Placed {
  const specs = raw.map((r) => ModuleServiceSpec.parse(r));
  const out: Placed = { services: {}, networks: [], dirs: [], resolv: false, disabled: [] };
  const nets = new Set<string>();
  const seen = new Set<string>();
  for (const spec of [...specs].sort((a, b) => `${a.module}/${a.service}`.localeCompare(`${b.module}/${b.service}`))) {
    const at = `${spec.module}/${spec.service}`;
    if (seen.has(at)) throw new Error(`module service ${at} is listed twice`);
    seen.add(at);
    const where = placement(spec, { runsc: o.runsc });
    if ("disabled" in where) {
      out.disabled.push({ module: spec.module, service: spec.service, reason: where.disabled });
      continue;
    }
    const network = placedNetwork(spec.module);
    nets.add(network);
    const dir = placedDir(o.paths, spec.module, spec.service);
    if (spec.volume) out.dirs.push(dir);
    if (where.runtime === "runsc") out.resolv = true;
    const name = serviceName(spec.module, spec.service);
    if (name in out.services) throw new Error(`module service ${at} would replace another module's container ${name}`);
    out.services[name] = {
      image: spec.image,
      runtime: where.runtime,
      ...(spec.command ? { command: spec.command.map(dollars) } : {}),
      ...(Object.keys(spec.env).length ? { environment: Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, dollars(v)])) } : {}),
      read_only: true,
      tmpfs: ["/tmp:size=16m"],
      ...(spec.volume || where.runtime === "runsc" ? { volumes: [...(spec.volume ? [`${dir}:${PLACED_DATA}`] : []), ...(where.runtime === "runsc" ? [`${placedResolv(o.paths)}:/etc/resolv.conf:ro`] : [])] } : {}),
      init: true,
      cap_drop: ["ALL"],
      security_opt: ["no-new-privileges:true"],
      mem_limit: `${spec.limits.memoryMb}m`,
      cpus: cpusOf(spec.limits.cpus),
      pids_limit: spec.limits.pids,
      restart: "unless-stopped",
      // The kernel reaches it at its derived name (the compose service's own); no alias a module chose, which could shadow a core name
      // such as postgres in the kernel's view once it joins the network. Outbound internet is the network's default.
      networks: [network],
      logging: o.log,
    };
  }
  out.networks = [...nets].sort();
  return out;
}
