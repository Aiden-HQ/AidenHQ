// How a conversation is found, read and chased: each connection module contributes an `open-loops.chase?` entry (prefix, the
// conversation key's template, a read tool with templated arguments, a draft tool, and optionally its delete tool); Open Loops
// keeps no list of its own.
import { isMap, type HostApi } from "@aidenhq/core-sdk";

export type Chase = { connection: string; prefix: string; conv: string; read: { tool: string; args: Record<string, string> }; draft: string; delete?: string };
type Part = { resource?: string; thread?: string; account?: string };

const s = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

export async function chaseEntries(host: HostApi["host"]): Promise<Chase[]> {
  const got = await host("points.read", { point: "chase" });
  const out: Chase[] = [];
  for (const e of Array.isArray(got) ? got : []) {
    const x = isMap(e) && isMap(e.entry) ? e.entry : undefined;
    const read = x && isMap(x.read) ? x.read : undefined;
    const args = read && isMap(read.args) ? Object.fromEntries(Object.entries(read.args).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : []))) : undefined;
    const del = x && s(x.delete);
    if (!x || !read || !args || !s(x.connection) || !s(x.prefix) || !s(x.conv) || !s(read.tool) || !s(x.draft)) continue;
    out.push({ connection: String(x.connection), prefix: String(x.prefix), conv: String(x.conv), read: { tool: String(read.tool), args }, draft: String(x.draft), ...(del ? { delete: del } : {}) });
  }
  return out;
}

/** A template's {resource}, {thread} and {account} filled in; null when one it names is missing. */
export function fill(template: string, p: Part): string | null {
  let missing = false;
  const out = template.replace(/\{(resource_id|resource|thread|account)\}/g, (_, k: keyof Part | "resource_id") => {
    // `resource_id`: the resource's own id, without the workspace a qualified one (`T1:C9`) carries before it.
    const v = k === "resource_id" ? p.resource?.split(":").at(-1) : p[k];
    if (v === undefined) missing = true;
    return v ?? "";
  });
  return missing ? null : out;
}

/** A key as Intake stores it: anything outside word characters and `.:/@#-` is `-`, at most 200 characters. */
export const safe = (s: string): string => s.replace(/[^\w.:/@#-]/g, "-").slice(0, 200);

/** The conversation key of an item or an origin on one connection, built as Intake names conversations (`@` in a resource is `_`). */
export function convOf(c: Chase, p: Part): string | null {
  const conv = fill(c.conv, { ...p, ...(p.resource ? { resource: p.resource.replace(/@/g, "_") } : {}) });
  return conv === null ? null : safe(`${c.prefix}:${conv}`);
}

/** The parts of a conversation key `<prefix>:<resource>:<thread>` or `<prefix>:<thread>`, by the entry's template. */
export function partsOf(c: Chase, conv: string): Part {
  const rest = conv.startsWith(`${c.prefix}:`) ? conv.slice(c.prefix.length + 1) : conv;
  if (!c.conv.includes("{resource}")) return { thread: rest };
  const at = rest.indexOf(":");
  return at < 0 ? { thread: rest } : { resource: rest.slice(0, at), thread: rest.slice(at + 1) };
}

/** The read's arguments, templated from the obligation's origin; null when one it names is missing. */
export function readArgs(c: Chase, p: Part): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.read.args)) {
    const f = fill(v, p);
    // An argument that names the account is left out when none is known (Gmail then reads through every account).
    if (f === null) {
      if (v === "{account}") continue;
      return null;
    }
    out[k] = f;
  }
  return out;
}

/** `from` plus `n` workdays (Monday to Friday) in the owner's zone: the quiet period a chase waits. */
export function addWorkdays(from: Date, n: number, timezone: string): Date {
  const weekday = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(d);
  let d = new Date(from);
  for (let left = n; left > 0; ) {
    d = new Date(d.getTime() + 86_400_000);
    const w = weekday(d);
    if (w !== "Sat" && w !== "Sun") left--;
  }
  return d;
}
