import type { Connection } from "@aidenhq/core-sdk";
import { isDeepStrictEqual } from "node:util";
import PostalMime, { type Address } from "postal-mime";
import webpush from "web-push";
import { z } from "zod";
import { hostMatches } from "./host-api.ts";

// The kernel's trusted side of a planned write ([R:core.one-executor]): what a module's `plan:` returned is checked
// against the signed logical arguments before anything is stored, by decoding each request with the tool's declared
// `verify.format`. Hashing the worker's output alone would also preserve a wrongly rendered request. The `webpush`
// renderer lives here too: its endpoint and keys come from the kernel's subscription rows, never from the worker.

const Pointer = z.object({ arg: z.string(), at: z.string() });
/** A tool's declared `verify`, as stored in `core.tools.sends`. */
export const Verify = z.object({
  format: z.enum(["json", "mime", "form", "webpush"]),
  recipient: Pointer.optional(),
  content: Pointer.optional(),
  fixed: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
});
export type Verify = z.infer<typeof Verify>;
type Tool = { signs?: string; verify?: Verify };

// The headers a plan may set: credentials are the kernel's alone.
const PLAN_HEADERS = new Set(["content-type", "content-encoding", "ttl", "urgency", "topic"]);
const Ref = z.strictObject({ $ref: z.string() });
const Segment = z.union([z.string(), Ref]);
const PlanRequest = z.strictObject({
  method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
  path: z.union([z.string().min(1), z.array(Segment).min(1)]),
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  body_base64: z.string().optional(),
});
export type PlanRequest = z.infer<typeof PlanRequest>;
const Webpush = z.strictObject({
  subscription: z.string().min(1),
  payload: z.unknown(),
  urgency: z.enum(["low", "normal", "high"]).optional(),
  ttl_s: z.number().int().min(0).max(2_419_200).optional(),
});
export const Plan = z.union([z.strictObject({ requests: z.array(PlanRequest).min(1).max(10) }), z.strictObject({ webpush: Webpush })]);
export type Plan = z.infer<typeof Plan>;

/** What is stored as a write's `rendered` and what the executor sends: a plan's requests as the worker wrote them
 *  (their `$ref`s resolved only at send time), or a push already encrypted for its subscription. */
const StoredRequest = z.union([PlanRequest, z.strictObject({ webpush: z.strictObject({ url: z.string(), headers: z.record(z.string(), z.string()), body_base64: z.string() }) })]);
export const Rendered = z.strictObject({ requests: z.array(StoredRequest).min(1) });
export type Rendered = z.infer<typeof Rendered>;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const scalar = (v: unknown): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const header = (h: Record<string, string> | undefined, name: string) => Object.entries(h ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];

/** RFC 6901: the value at `pointer` in `doc`, or `undefined` when there is none. */
export function pointerGet(doc: unknown, pointer: string): unknown {
  if (pointer === "") return doc;
  if (!pointer.startsWith("/")) return undefined;
  let at = doc;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(at)) at = /^(0|[1-9]\d*)$/.test(key) ? at[Number(key)] : undefined;
    else if (isMap(at) && Object.hasOwn(at, key)) at = at[key];
    else return undefined;
  }
  return at;
}

const REF = /^(\d+)#(\/.*)?$/;
/** Every `{ $ref }` in a request, with where it may point: only at an earlier response. */
function refsOf(req: PlanRequest): string[] {
  const out: string[] = [];
  if (Array.isArray(req.path)) for (const s of req.path) if (typeof s !== "string") out.push(s.$ref);
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isMap(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === "$ref" && typeof v.$ref === "string") out.push(v.$ref);
      else Object.values(v).forEach(walk);
    }
  };
  walk(req.body);
  return out;
}
const refIndex = (ref: string): number | undefined => {
  const m = REF.exec(ref);
  return m ? Number(m[1]) : undefined;
};

/** The URL a request goes to: a path under the connection's base, or an absolute URL at one of its hosts. `ref`
 *  answers each `$ref` (a path segment, encoded as one); absent, a stand-in checks the shape alone. */
export function targetOf(c: Connection, req: PlanRequest, o: { allowHttp: boolean; ref?(ref: string): string | undefined }): URL | string {
  if (c.transport.kind !== "http") return "not an http connection";
  const base = new URL(c.transport.base);
  const hosts = [base.host, ...(c.hosts ?? [])];
  const resolve = (r: string) => (o.ref ? o.ref(r) : "x");
  let path: string;
  if (typeof req.path === "string") path = req.path;
  else {
    const parts: string[] = [];
    for (const s of req.path) {
      if (typeof s === "string") parts.push(s);
      else {
        const v = resolve(s.$ref);
        if (v === undefined) return `${s.$ref} does not resolve to a value from an earlier response`;
        parts.push(encodeURIComponent(v));
      }
    }
    path = parts.join("");
  }
  let url: URL;
  try {
    url = /^https?:\/\//i.test(path) ? new URL(path) : new URL(base.origin + base.pathname.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`));
  } catch {
    return `${path} is not a url`;
  }
  for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.append(k, v);
  if (url.username || url.password) return "credentials in the url are not allowed";
  if (url.protocol !== "https:" && !(o.allowHttp && url.protocol === "http:")) return `${url.origin} is not https`;
  // A credential goes to the default port or to a port the host entry names.
  if (!hosts.some((h) => hostMatches(h, url.hostname, url.port) && (url.port === "" || h.includes(":")))) return `${url.host} is not one of ${base.host}'s hosts`;
  return url;
}

const addresses = (list: Address[] | undefined): string[] =>
  (list ?? []).flatMap((a) => (a.group ? a.group.map((g) => g.address) : [a.address])).filter((a): a is string => typeof a === "string" && a !== "").map((a) => a.toLowerCase());
const addressOf = (s: string) => (/<([^>]+)>/.exec(s)?.[1] ?? s).trim().toLowerCase();
const lines = (t: string) => t.replace(/\r\n/g, "\n").trimEnd();
const RECIPIENTS = ["to", "cc", "bcc"];

/** One request decoded with the declared format, as the document its pointers read. A MIME message decodes to the
 *  header and text views `at` names. */
async function decode(format: Verify["format"], req: PlanRequest): Promise<{ doc: unknown } | { mime: Awaited<ReturnType<typeof PostalMime.parse>> } | string> {
  const type = (header(req.headers, "content-type") ?? "").toLowerCase();
  switch (format) {
    case "json":
      if (req.body === undefined || req.body_base64 !== undefined) return "a json request carries its body as `body`";
      if (type && !type.startsWith("application/json")) return `a json request is sent as application/json, not ${type}`;
      return { doc: req.body };
    case "form": {
      if (!isMap(req.body) || req.body_base64 !== undefined) return "a form request carries its fields as an object `body`";
      if (!type.startsWith("application/x-www-form-urlencoded")) return "a form request is sent as application/x-www-form-urlencoded";
      const fields: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.body)) {
        if (!scalar(v)) return `form field ${k} is not text`;
        fields[k] = String(v);
      }
      return { doc: fields };
    }
    case "mime": {
      if (!type.startsWith("message/rfc822")) return "a mime request is sent as message/rfc822";
      const raw = req.body_base64 !== undefined ? Buffer.from(req.body_base64, "base64") : typeof req.body === "string" ? Buffer.from(req.body) : undefined;
      if (!raw) return "a mime request carries the message as `body_base64` or a text `body`";
      return { mime: await PostalMime.parse(raw) };
    }
    case "webpush":
      return "a webpush plan is a `webpush` result, not requests";
    default: {
      const never: never = format;
      return never;
    }
  }
}

const same = (a: unknown, b: unknown) => (scalar(a) && scalar(b) ? String(a) === String(b) : isDeepStrictEqual(a, b));

/** A problem with the request against the signed args and the declaration, or undefined. */
async function checkRequest(v: Verify, req: PlanRequest, args: Record<string, unknown>): Promise<string | undefined> {
  for (const k of Object.keys(req.headers ?? {})) if (!PLAN_HEADERS.has(k.toLowerCase())) return `header ${k} is the kernel's to set`;
  if (req.body !== undefined && req.body_base64 !== undefined) return "a request carries `body` or `body_base64`, not both";
  const d = await decode(v.format, req);
  if (typeof d === "string") return d;
  if ("mime" in d) return checkMime(v, d.mime, args);
  for (const [name, pt] of [["recipient", v.recipient], ["content", v.content]] as const) {
    if (!pt) continue;
    if (!Object.hasOwn(args, pt.arg)) return `${name}: the tool has no argument ${pt.arg}`;
    const got = pointerGet(d.doc, pt.at);
    if (!same(got, args[pt.arg])) return `the ${name} in the request (${pt.at}) is not the argument ${pt.arg} the agent gave`;
  }
  for (const [at, want] of Object.entries(v.fixed ?? {})) if (!same(pointerGet(d.doc, at), want)) return `${at} must be ${JSON.stringify(want)} in the request`;
  return undefined;
}

function checkMime(v: Verify, m: Awaited<ReturnType<typeof PostalMime.parse>>, args: Record<string, unknown>): string | undefined {
  // The reader sees the html part, so a message may carry only the text the check read.
  if (m.html) return "a mime message carries a text part only: an html part is not what was checked";
  if (m.attachments?.length) return "a mime message carries no attachments";
  const headerOf = (name: string) => m.headers.find((h) => h.key === name.toLowerCase())?.value;
  const want = new Set<string>();
  for (const [name, pt] of [["recipient", v.recipient], ["content", v.content]] as const) {
    if (!pt) continue;
    if (!Object.hasOwn(args, pt.arg)) return `${name}: the tool has no argument ${pt.arg}`;
    const arg = args[pt.arg];
    if (pt.at.toLowerCase() === "text") {
      if (typeof arg !== "string" || lines(m.text ?? "") !== lines(arg)) return `the text of the message is not the argument ${pt.arg} the agent gave`;
      continue;
    }
    const h = pt.at.toLowerCase();
    if (RECIPIENTS.includes(h)) {
      want.add(h);
      const given = (Array.isArray(arg) ? arg : [arg]).map((a) => (typeof a === "string" ? addressOf(a) : "")).sort();
      const sent = addresses(h === "to" ? m.to : h === "cc" ? m.cc : m.bcc).sort();
      if (!isDeepStrictEqual(given, sent)) return `the ${pt.at} header is not the argument ${pt.arg} the agent gave`;
    } else if (typeof arg !== "string" || (headerOf(h) ?? "").trim() !== arg.trim()) return `the ${pt.at} header is not the argument ${pt.arg} the agent gave`;
  }
  for (const [at, value] of Object.entries(v.fixed ?? {})) {
    if (at.toLowerCase() === "text" ? lines(m.text ?? "") !== lines(String(value)) : (headerOf(at) ?? "").trim() !== String(value)) return `the ${at} of the message must be ${JSON.stringify(value)}`;
    if (RECIPIENTS.includes(at.toLowerCase())) want.add(at.toLowerCase());
  }
  // No recipient beyond the ones declared: a hidden Cc or Bcc would send the words to someone the agent never named.
  for (const h of RECIPIENTS) if (!want.has(h) && (headerOf(h) ?? "").trim() !== "") return `the message has a ${h} recipient the agent did not name`;
  return undefined;
}

/** The problem with a plan against the tool's declaration and the signed args, or undefined when it renders what was
 *  signed. A `refs` problem is a plan the executor could never complete. */
export async function checkPlan(c: Connection, o: { tool: Tool; plan: Plan; args: unknown; allowHttp: boolean }): Promise<string | undefined> {
  const { tool, plan, args } = o;
  const verify = tool.verify;
  if (!verify) return "the tool declares no `verify`, so what it plans cannot be checked";
  if (!isMap(args)) return "the arguments are not an object";
  const signs = tool.signs;
  if (signs !== undefined && verify.content?.arg !== signs) return `a signing tool's verify.content must name its signed field ${signs}`;
  if ("webpush" in plan) {
    if (verify.format !== "webpush") return `the tool declares verify.format ${verify.format}, and its plan is a webpush`;
    const doc = { subscription: plan.webpush.subscription, payload: plan.webpush.payload };
    for (const [name, pt] of [["recipient", verify.recipient], ["content", verify.content]] as const) {
      if (!pt) continue;
      if (!Object.hasOwn(args, pt.arg)) return `${name}: the tool has no argument ${pt.arg}`;
      if (!same(pointerGet(doc, pt.at), args[pt.arg])) return `the ${name} of the push (${pt.at}) is not the argument ${pt.arg} the agent gave`;
    }
    for (const [at, want] of Object.entries(verify.fixed ?? {})) if (!same(pointerGet(doc, at), want)) return `${at} must be ${JSON.stringify(want)} in the push`;
    return undefined;
  }
  if (verify.format === "webpush") return "the tool declares verify.format webpush, and its plan is requests";
  for (const [i, req] of plan.requests.entries()) {
    for (const ref of refsOf(req)) {
      const at = refIndex(ref);
      if (at === undefined || at >= i) return `request ${i}: ${ref} must name an earlier request ("<index>#<pointer>")`;
    }
    const target = targetOf(c, req, { allowHttp: o.allowHttp });
    if (typeof target === "string") return `request ${i}: ${target}`;
    const bad = await checkRequest(verify, req, args);
    if (bad) return `request ${i}: ${bad}`;
  }
  return undefined;
}

/** A webpush encrypted for the subscription (RFC 8291 aes128gcm). The VAPID header (RFC 8292) is not made here: the
 *  executor signs it at send time from the vault's key, so no key is ever stored with the request. */
export async function renderWebpush(p: z.infer<typeof Webpush>, sub: { endpoint: string; p256dh: string; auth: string }): Promise<Rendered["requests"][number]> {
  const d = webpush.generateRequestDetails(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    JSON.stringify(p.payload ?? null),
    { TTL: p.ttl_s ?? 86_400, urgency: p.urgency ?? "normal", contentEncoding: "aes128gcm" },
  ) as { endpoint: string; headers: Record<string, string>; body: Buffer | null }; // as: @types/web-push declares the details as `object`
  if (!d.body) throw new Error("web push produced no body");
  const keep = new Set(["ttl", "urgency", "content-encoding", "content-type"]);
  const headers = Object.fromEntries(Object.entries(d.headers).filter(([k]) => keep.has(k.toLowerCase())).map(([k, v]) => [k, String(v)]));
  return { webpush: { url: d.endpoint, headers, body_base64: d.body.toString("base64") } };
}

export function vapidHeader(url: URL, key: { subject: string; publicKey: string; privateKey: string }): string {
  const h = webpush.getVapidHeaders(url.origin, key.subject, key.publicKey, key.privateKey, "aes128gcm") as { Authorization: string }; // as: @types/web-push declares the headers as `object`
  return h.Authorization;
}
