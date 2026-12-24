// The worker's one way to the SSH service: `ctx.services.call("ssh", ...)` on its fixed API. Answers are narrowed by hand (a worker bundle
// carries no schema library), and an error answer is only ever the service's own words, which never hold a key.
import { isMap, z } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";
import { withDefaults, type Machine, type Problem } from "../service/src/config.ts";
import { type Row } from "./store.ts";

export type Reply = { status: number; body: Row };

export async function svc(ctx: HostApi, method: string, path: string, body?: unknown, bodySecret?: { secret: string; field: string }): Promise<Reply> {
  const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const res = await ctx.services.call("ssh", { method, path, ...(text === undefined ? {} : { body: text }), ...(bodySecret ? { body_secret: bodySecret } : {}) });
  let parsed: unknown = {};
  try {
    parsed = res.body.trim() ? JSON.parse(res.body) : {};
  } catch {
    parsed = {};
  }
  return { status: res.status, body: isMap(parsed) ? parsed : {} };
}

/** An answer that must be a success: the service's own error text otherwise. */
export function ok(r: Reply, what: string): Row {
  if (r.status >= 200 && r.status < 300) return r.body;
  throw new Error(typeof r.body.error === "string" ? r.body.error : `${what}: the service answered ${r.status}`);
}

export interface Fleet {
  machines: Machine[];
  problems: Problem[];
  keys: string[];
  timeZone: string;
}

/** A saved setting (the revision the Board's save is based on), never the running service's copy, which lags a save. */
async function saved(ctx: HostApi, key: string): Promise<unknown> {
  const got = z.record(z.string(), z.object({ value: z.unknown() }).optional()).parse(await ctx.host("settings.read", { keys: [key] }));
  return got[key]?.value;
}

export const savedList = async (ctx: HostApi): Promise<unknown> => (await saved(ctx, "servers_machines")) ?? [];

/** With no server saved the SSH service is not running (manifest `on_demand`), so nothing asks it. */
export async function noServers(ctx: HostApi): Promise<boolean> {
  const list = await savedList(ctx);
  return Array.isArray(list) && list.length === 0;
}

const synced = new WeakSet<HostApi["call"]>();

/** The owner's keys, from the vault to the service: the kernel builds the body from the module's `servers_keys` secret, so the worker never reads one. Once per call. */
export async function syncKeys(ctx: HostApi): Promise<void> {
  if (synced.has(ctx.call)) return;
  const r = ok(await svc(ctx, "PUT", "/keys", undefined, { secret: "servers_keys", field: "private_key" }), "sending the keys to the SSH service");
  // A saved key the service cannot use is said by name (never its text): the machine would otherwise keep signing in with the old one.
  const refused = Array.isArray(r.refused) ? r.refused.filter(isMap).map((e) => `${String(e.key)}: ${String(e.error)}`) : [];
  if (refused.length) throw new Error(`the SSH service refused ${refused.join("; ")}: set the key again in the Sign-ins panel`);
  synced.add(ctx.call);
}

export async function fleet(ctx: HostApi): Promise<Fleet> {
  if (await noServers(ctx)) {
    const zone = await saved(ctx, "servers_timezone");
    return { machines: [], problems: [], keys: [], timeZone: typeof zone === "string" && zone ? zone : "UTC" };
  }
  await syncKeys(ctx);
  const b = ok(await svc(ctx, "GET", "/machines"), "reading the servers");
  const list = Array.isArray(b.machines) ? b.machines : [];
  const problems = Array.isArray(b.problems) ? b.problems.filter(isMap).map((p) => ({ field: String(p.field), message: String(p.message) })) : [];
  return {
    machines: list.filter(isMap).map((m) => withDefaults(m)),
    problems,
    keys: Array.isArray(b.keys) ? b.keys.filter((k): k is string => typeof k === "string") : [],
    timeZone: typeof b.time_zone === "string" && b.time_zone ? b.time_zone : "UTC",
  };
}
