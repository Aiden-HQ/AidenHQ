import { CONNECTED_KEY, HostFns, Service, SERVICE_OWNER_SETTINGS, whenHolds, whenKeys, type Manifest } from "@aidenhq/core-sdk";
import { z } from "zod";
import { errText, ModuleServiceSpec, serviceName, serviceTokenFile, type WorkspaceId } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { entryField, entryKeys, readModuleSecret } from "./module-secrets.ts";
import { HostRefused, type HostFn, type LiveCall } from "./workers.ts";

// A module's own foreign-runtime containers (phase 3b Task 10; decisions.md 2026-12-06). The kernel only derives what
// to place and forwards a module's calls to its own service; the updater places them (phase 7).

const Row = z.object({ name: z.string(), tier: z.enum(["local", "third-party"]), services: z.record(z.string(), Service) });
const DEFAULT_PIDS = 512;

// A `${settings.<key>}` reference in a service's environment.
const settingRefs = () => /\$\{settings\.([A-Za-z0-9_.-]+)\}/g;

/** The core settings any module's service may read besides its own (Primer seeds its owner by email). */
export const SERVICE_CORE_SETTINGS = SERVICE_OWNER_SETTINGS;

/** The settings a module's declared services read (their environment, the keys of a `when`, an `on_demand` setting): a change to one is pushed to the updater. */
export function serviceSettings(services: Record<string, Service> | undefined): string[] {
  const keys = new Set<string>();
  for (const s of Object.values(services ?? {})) {
    for (const v of Object.values(s.env ?? {})) for (const [, key = ""] of v.matchAll(settingRefs())) keys.add(key);
    for (const key of whenKeys(s.when)) keys.add(key);
    if (s.on_demand && "setting" in s.on_demand) keys.add(s.on_demand.setting);
  }
  return [...keys].sort();
}

/** `connected_<connection>` as a service's `when` reads it: "true" while that connection is set up and its module is loaded and on, else "false". A connection
 * that worked and has a passing problem still counts (a Telegram hiccup never restarts the transcriber); one never connected, or signed out, does not. */
export async function connectedValue(tx: Tx, ws: WorkspaceId, key: string): Promise<string | undefined> {
  const connection = CONNECTED_KEY.exec(key)?.[1];
  if (connection === undefined) return undefined;
  const { rowCount } = await tx.query(
    `select 1 from core.connections c join core.modules m on m.workspace_id = c.workspace_id and m.name = c.module
      where c.workspace_id = $1 and c.name = $2 and (c.status = 'connected' or (c.status = 'problem' and c.last_ok_at is not null)) and m.state = 'loaded' and m.enabled`,
    [ws, connection],
  );
  return rowCount ? "true" : "false";
}

/** A service that runs only once the owner starts setting it up (`on_demand`), by the name the updater places it under. */
export type OnDemand = { service: string; needs: { connection: string } | { setting: string } };

/** Every on-demand service of a manifest: its own (`services:`) and its adapters' (`transport.on_demand`). */
export const onDemandServices = (m: Pick<Manifest, "services" | "connections">): OnDemand[] => [
  ...Object.entries(m.services ?? {}).flatMap(([service, s]) => (s.on_demand ? [{ service, needs: s.on_demand }] : [])),
  ...Object.entries(m.connections ?? {}).flatMap(([connection, c]) => (c.transport.kind === "adapter" && c.transport.on_demand ? [{ service: c.transport.service, needs: { connection } }] : [])),
];

/** Whether an on-demand service is wanted: its connection is linked (now or once, until it is disconnected) or the owner pressed Connect
 * within the last hour; or its setting holds something. */
export async function inUse(tx: Tx, ws: WorkspaceId, needs: OnDemand["needs"], setting: (key: string) => Promise<unknown>): Promise<boolean> {
  if ("setting" in needs) {
    const v = await setting(needs.setting);
    return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "" && v !== false;
  }
  const { rowCount } = await tx.query(
    `select 1 from core.connections where workspace_id = $1 and name = $2
        and (status = 'connected' or last_ok_at is not null or connected_at is not null or account is not null or setup_started_at > now() - interval '1 hour')`,
    [ws, needs.connection],
  );
  return rowCount === 1;
}

const megabytes = (memory: string) => Number(memory.slice(0, -1)) * (memory.endsWith("g") ? 1024 : 1);
/** A setting's value as the environment carries it: a string as is, anything else as JSON. */
export const asEnv = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/**
 * The host-apply body's `module_services`: every service of the named local and third-party modules that are loaded,
 * with each `${settings.<key>}` in its environment and each `when` key resolved as an official module's are: the module's
 * own setting (`setting`), the owner's name and email (`owner`), or whether a connection is connected
 * (`connected_<name>`). An official module's services are never here: they are the release's foreign runtimes, switched by
 * `foreign_enabled`.
 */
export async function moduleServices(tx: Tx, ws: WorkspaceId, modules: string[], setting: (module: string, key: string) => Promise<unknown>, owner: (key: string) => Promise<unknown>): Promise<ModuleServiceSpec[]> {
  const valueOf = async (module: string, key: string): Promise<unknown> => {
    const own = await setting(module, key);
    if (own !== undefined) return own;
    if (SERVICE_CORE_SETTINGS.includes(key)) return owner(key);
    return connectedValue(tx, ws, key);
  };
  const { rows } = await tx.query("select name, tier, services from core.modules where workspace_id = $1 and name = any($2) and state = 'loaded' and tier <> 'official' order by name", [ws, modules]);
  const out: ModuleServiceSpec[] = [];
  for (const r of rows.map((x) => Row.parse(x))) {
    for (const [service, s] of Object.entries(r.services).sort(([a], [b]) => a.localeCompare(b))) {
      // A service whose `when` does not hold for the module's settings is not placed.
      const tested = new Map<string, string>();
      for (const key of whenKeys(s.when)) tested.set(key, asEnv(await valueOf(r.name, key)));
      if (!whenHolds(s.when, (k) => tested.get(k))) continue;
      if (s.on_demand && !(await inUse(tx, ws, s.on_demand, (key) => valueOf(r.name, key)))) continue;
      // Every referenced value first, then one substitution over the template: a value's text is never read as a pattern.
      const refs = settingRefs();
      const values = new Map<string, string>();
      for (const v of Object.values(s.env ?? {})) for (const [, key = ""] of v.matchAll(refs)) if (!values.has(key)) values.set(key, asEnv(await valueOf(r.name, key)));
      const env = Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, v.replace(refs, (_m, key: string) => values.get(key) ?? "")]));
      out.push(
        ModuleServiceSpec.parse({
          module: r.name,
          service,
          tier: r.tier,
          image: s.image,
          port: s.port,
          ...(s.command ? { command: s.command } : {}),
          env,
          volume: s.volume === true,
          limits: { memoryMb: megabytes(s.limits.memory), ...(s.limits.cpus ? { cpus: s.limits.cpus } : {}), pids: s.limits.pids ?? DEFAULT_PIDS },
        }),
      );
    }
  }
  return out;
}

// A response fits one protocol frame with room for JSON escaping, as http.fetch's does.
const MAX_BODY = 6 * 1024 * 1024;
// Headers the kernel or the transport owns; a service holds no credential, so none is ever forwarded to it.
const FORBIDDEN = new Set(["authorization", "proxy-authorization", "cookie", "host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "keep-alive"]);
const Call = HostFns["services.call"].args;

async function readCapped(res: Response, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new HostRefused(`the service's answer is over ${max} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** The body a `body_secret` names: the module's own map secret declared for this service, as `{ <key>: <field> }` for each entry that has the field. */
function secretBody(module: LiveCall["module"], service: string, b: { secret: string; field: string }, vault: { get(name: string): string | undefined }): string {
  const decl = module.manifest.secrets && Object.hasOwn(module.manifest.secrets, b.secret) ? module.manifest.secrets[b.secret] : undefined;
  if (decl?.service !== service) throw new HostRefused(`secret ${b.secret} is not declared for service ${service}: a module sends a service only a secret it names there`);
  const raw = readModuleSecret(vault, module.name, b.secret);
  return JSON.stringify(Object.fromEntries(entryKeys(raw, b.field).map((k) => [k, entryField(raw, k, b.field)])));
}

/**
 * `services.call`: a module's worker reaches one of its own declared services, at the address the kernel derives from
 * the calling module and the service name alone. Nothing of the kernel's (token, credential, cookie) rides on it, it
 * follows no redirect, and it ends with its call.
 */
export function serviceFns(o: { urlOf(module: string, service: string, port: number): string; vault: { get(name: string): string | undefined }; credential: ServiceCredential }): Map<string, HostFn> {
  const run = async (call: LiveCall, raw: unknown): Promise<unknown> => {
    if (call.preReview) throw new HostRefused("a hook that runs before review may not call a service");
    const a = Call.parse(raw);
    const decl = call.module.manifest.services && Object.hasOwn(call.module.manifest.services, a.service) ? call.module.manifest.services[a.service] : undefined;
    if (!decl) throw new HostRefused(`service ${a.service} is not declared by module ${call.module.name}: a module reaches only its own services`);
    if ([a.body, a.body_base64, a.body_secret].filter((x) => x !== undefined).length > 1) throw new HostRefused("send one of body, body_base64 and body_secret");
    for (const k of Object.keys(a.headers ?? {})) if (FORBIDDEN.has(k.toLowerCase()) || k.toLowerCase().startsWith("proxy-")) throw new HostRefused(`header ${k} is not sent to a service`);
    const base = new URL(o.urlOf(call.module.name, a.service, decl.port));
    const url = new URL(a.path, base);
    if (url.origin !== base.origin) throw new HostRefused("the path leaves the service's address");
    const bearer = decl.credential ? await o.credential(call.module.name, a.service) : undefined;
    if (decl.credential && !bearer) throw new HostRefused(`service ${a.service} has no credential yet: the updater makes it when the module is switched on`);
    if (call.ended || Date.now() >= call.deadline) throw new HostRefused("the call ended");
    const ctrl = new AbortController();
    const hook = () => ctrl.abort();
    call.cleanup.push(hook);
    const timer = setTimeout(() => ctrl.abort(), Math.max(1, call.deadline - Date.now()));
    try {
      const body = a.body_secret ? Buffer.from(secretBody(call.module, a.service, a.body_secret, o.vault)) : a.body_base64 !== undefined ? Buffer.from(a.body_base64, "base64") : a.body !== undefined ? Buffer.from(a.body) : undefined;
      const res = await fetch(url, { method: a.method ?? (body ? "POST" : "GET"), headers: { ...a.headers, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, redirect: "manual", signal: ctrl.signal, ...(body ? { body } : {}) });
      const bytes = await readCapped(res, MAX_BODY);
      return { status: res.status, headers: Object.fromEntries(res.headers), body: bytes.toString("utf8") };
    } catch (err) {
      if (err instanceof HostRefused) throw err;
      throw new HostRefused(`service ${a.service} did not answer: ${errText(err)}`);
    } finally {
      clearTimeout(timer);
      const i = call.cleanup.indexOf(hook);
      if (i >= 0) call.cleanup.splice(i, 1);
    }
  };
  return new Map([["services.call", { args: Call, declared: (m) => Object.keys(m.manifest.services ?? {}).length > 0, run }]]);
}

/**
 * The bearer of a module's service declared with `credential: true` (an official module's alone), made per install by the updater;
 * undefined for any other service, or before it is made. Only the kernel reads it, for its own requests to the service
 * (`services.call`, a socket relayed to the Board): no module code is ever handed it.
 */
export function serviceCredentials(o: { vault: { get(name: string): string | undefined }; declared(module: string, service: string): boolean }) {
  return async (module: string, service: string): Promise<string | undefined> => (o.declared(module, service) ? o.vault.get(serviceTokenFile(module, service)) : undefined);
}
export type ServiceCredential = ReturnType<typeof serviceCredentials>;

/**
 * Whether `url` is one of `module`'s own declared services at the kernel's address for it (`http://<serviceName>:<port>/...`): the
 * one place an MCP connection may use plain http and a private address. Derived from the module's own manifest, never another's.
 */
export function ownServiceUrl(module: string, services: Record<string, { port: number }> | undefined, url: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  if (u.protocol !== "http:" || u.username || u.password) return false;
  const port = u.port || "80";
  return Object.entries(services ?? {}).some(([name, s]) => u.hostname === serviceName(module, name) && port === String(s.port));
}

/** The kernel's address for a module's service: its container on the module's network, which the kernel joins. */
export const defaultServiceUrl = (module: string, service: string, port: number) => `http://${serviceName(module, service)}:${port}`;
