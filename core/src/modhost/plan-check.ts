import { clipText, expandField, fieldAt, signedPaths, type Connection } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import PostalMime, { type Address } from "postal-mime";
import { generateRequestDetails } from "web-push";
import { z } from "zod";
import { hostMatches } from "../../sdk/src/setting-checks.ts";
import { errText, isMap } from "../kinds/index.ts";

// The kernel's trusted side of a planned write ([R:core.one-executor]): what a module's `plan:` returned is checked
// against the signed logical arguments before anything is stored, by decoding each request with the tool's declared
// `verify.format`. Hashing the worker's output alone would also preserve a wrongly rendered request. The `webpush`
// renderer lives here too: its endpoint and keys come from the kernel's subscription rows, never from the worker.

const Pointer = z.object({ arg: z.string(), at: z.string(), each: z.string().optional(), route: z.string().optional(), required: z.literal(true).optional() });
/** The value a pointer reads: with `each`, the list at `at` mapped to each item's value there. */
const pointed = (doc: unknown, pt: { at: string; each?: string | undefined }): unknown => {
  const got = pointerGet(doc, pt.at);
  return pt.each !== undefined && Array.isArray(got) ? got.map((x) => pointerGet(x, pt.each ?? "")) : got;
};
const onRoute = (route: string, req: PlanRequest, url: URL) => new RegExp(`^(?:${route})$`).test(`${req.method} ${url.pathname}`);
/** The route holds only when the argument `arg` has one of the values `in` (a permanent delete only in mode permanent). */
const ArgWhen = z.object({ arg: z.string(), in: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1) });
/** A body field's route, and its guard: `when: { arg, in }` holds on that argument's value; `when: { present }` while that argument is
 *  given; `when: { absent }` while it is not (a tool's two shapes, chosen by one optional argument). */
const Route = z.object({ route: z.string(), when: z.union([ArgWhen, z.object({ present: z.string() }), z.object({ absent: z.string() })]).optional() });
/** A body pointer only on requests on `route` (a tool that sends two shapes, Gmail's messages/send and its drafts/send). */
const RoutedRaw = z.object({ at: z.string(), route: z.string() });
/** A body field a request may carry: a bare name on every request, `{ at, route }` only on that route's requests. */
const Field = z.union([z.string(), z.object({ at: z.string(), route: z.string() })]);
/** A path segment (`at`: its 0-based index in the path as sent) that must be the argument itself: a delete acts on the one draft
 *  its argument names, so a plan that names another id is refused. `route` limits the pin to that route's requests. */
const PathArg = z.object({ arg: z.string(), at: z.number().int().min(0), route: z.string().optional() });
/** A tool's declared `verify`, as stored in `core.tools.sends`. `recipient` may list several pointers (To, Cc, Bcc);
 *  `raw` names the JSON body field that carries a `mime` message as base64url (Gmail's `{ raw, threadId }`). With `{ at, route }`
 *  it names the field on that route only, so one tool may send two shapes (Gmail's messages/send and drafts/send). */
export const Verify = z.object({
  format: z.enum(["json", "mime", "form", "webpush", "related"]),
  recipient: z.union([Pointer, z.array(Pointer).min(1)]).optional(),
  content: Pointer.extend({ clip: z.number().int().optional() }).optional(),
  raw: z.union([z.string(), z.array(RoutedRaw).min(1)]).optional(),
  // The route whose mime message may carry attachments after its text part (a send through a draft the owner attached files to), and
  // the argument that lists them ({ name, sha256 } each): the message carries exactly those files, in that order.
  attachments: z.object({ route: z.string(), arg: z.string() }).optional(),
  fixed: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  // The pins hold only on requests whose body value at `at` is one of `in` (Drive takes sendNotificationEmail only on
  // a user or group grant, the only kinds that mail anyone).
  // A route may hold only when an argument has one of the listed values (a permanent delete only in mode permanent).
  routes: z.array(z.union([z.string(), Route])).optional(),
  via: z.object({ route: z.string(), at: z.string(), answer: z.string() }).optional(),
  // The top-level body fields and query parameters a request may carry at all.
  only: z.object({ body: z.array(Field).optional(), query: z.array(z.string()).optional() }).optional(),
  // A body value, when present, must be the argument or one of its items (a grant names one of the given emails). `when` names an
  // argument the pointer holds only while it is given (a draft's /id names the draft_id, and only a send that passes one).
  member: z.array(Pointer.extend({ when: z.string().optional() })).optional(),
  // The path segments that must be the argument they name (the draft id a delete acts on).
  path: z.array(PathArg).min(1).optional(),
  // The plan holds exactly this many requests: a call that deletes one draft sends one DELETE, never several.
  requests: z.number().int().min(1).max(20).optional(),
  // The values a body field may hold: a scalar, or each item of a list, must match one of the patterns (whole match);
  // an absent field passes, and `[]` allows only an absent or empty one.
  allowed: z.record(z.string(), z.array(z.string())).optional(),
  fixed_when: z.object({ at: z.string(), in: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1) }).optional(),
});
type Pointer = z.infer<typeof Pointer>;
const recipients = (v: Verify): Pointer[] => (v.recipient === undefined ? [] : Array.isArray(v.recipient) ? v.recipient : [v.recipient]);
export type Verify = z.infer<typeof Verify>;
type Tool = { signs?: string; verify?: Verify };

// The headers a plan may set: credentials are the kernel's alone.
// `if-match` is a precondition: it can only make the vendor refuse.
const PLAN_HEADERS = new Set(["content-type", "content-encoding", "ttl", "urgency", "topic", "if-match"]);
const Ref = z.strictObject({ $ref: z.string() });
const Segment = z.union([z.string(), Ref]);
const PlanRequest = z.strictObject({
  // GET as a write: a reviewed read (an owner-added API's `request`, where every call is reviewed).
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.union([z.string().min(1), z.array(Segment).min(1)]),
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  body_base64: z.string().optional(),
  // A subset of the route's App permissions this request needs: a merge's route may name `contents` and `workflows`, and
  // the plan asks for `workflows` only when the PR's diff changes a workflow file. A name the route does not declare
  // narrows nothing (the route's own list stands).
  permissions: z.array(z.string().regex(/^[a-z_]{1,40}$/)).min(1).max(5).optional(),
  // A read-back after the write: in the JSON answer, the list at `at` (or, with `each`, the lists at `each` in every item of the array at `at`)
  // must hold `includes` and, when `excludes` is given, must not hold it. Without `excludes`, a list that proves it did not fails the write with
  // `why` (Gmail answers a label change 200 and may leave the thread as it was); with `excludes`, only every read-back showing neither change
  // proves it left nothing, and one showing only part of it leaves the write unknown, as an answer with no such list (not JSON, no list) does.
  // `omitted: "empty"`: the vendor leaves an empty list out of an item, or of the answer without `each` (Gmail omits `labelIds` from a message with none), so one without it holds nothing.
  expect: z.strictObject({ at: z.string(), each: z.string().optional(), omitted: z.literal("empty").optional(), includes: z.string().min(1), excludes: z.string().min(1).optional(), why: z.string().min(1).max(200) }).optional(),
});
export type PlanRequest = z.infer<typeof PlanRequest>;
const Webpush = z.strictObject({
  subscription: z.string().min(1),
  payload: z.unknown(),
  urgency: z.enum(["low", "normal", "high"]).optional(),
  ttl_s: z.number().int().min(0).max(2_419_200).optional(),
});
// A plan may hold no request for a no-op write (delivered with nothing sent), or up to 201: one write, then up to 200 GETs (a batch restore reads one thread back per entry; gmail_trash reads every targeted message back).
// `report`: facts the module wants in the write's result beside the vendor's own answer (a batch that left some entries out says which).
const Report = z.record(z.string(), z.unknown());
export const Plan = z.union([z.strictObject({ requests: z.array(PlanRequest).max(201), report: Report.optional() }), z.strictObject({ webpush: Webpush })]);
export type Plan = z.infer<typeof Plan>;

/** What is stored as a write's `rendered` and what the executor sends: a plan's requests as the worker wrote them,
 *  bound to their destination (their `$ref`s resolve only at send time), or a push for a stored subscription (encrypted
 *  at send time, so a retried intent hashes the same). */
const StoredRequest = z.union([PlanRequest, z.strictObject({ webpush: Webpush })]);
export const Rendered = z.strictObject({ requests: z.array(StoredRequest), report: Report.optional() });
export type Rendered = z.infer<typeof Rendered>;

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

/** A plan's reference to an earlier request's answer: `<index>#<json pointer>`. */
export const REF = /^(\d+)#(\/.*)?$/;
const isRef = (v: unknown): v is { $ref: string } => isMap(v) && Object.keys(v).length === 1 && typeof v.$ref === "string";
function walkRefs(v: unknown, into: string[]): void {
  if (Array.isArray(v)) v.forEach((x) => walkRefs(x, into));
  else if (isRef(v)) into.push(v.$ref);
  else if (isMap(v)) Object.values(v).forEach((x) => walkRefs(x, into));
}
const hasRef = (v: unknown): boolean => {
  const found: string[] = [];
  walkRefs(v, found);
  return found.length > 0;
};
/** Every `{ $ref }` in a request: each may point only at an earlier response. */
function refsOf(req: PlanRequest): string[] {
  const out: string[] = [];
  if (Array.isArray(req.path)) for (const s of req.path) if (typeof s !== "string") out.push(s.$ref);
  walkRefs(req.body, out);
  return out;
}

/** The request with its destination written into the path, so the stored (and hashed) request names where it goes and a
 *  change to the connection's base between intent and send cannot move it. */
export function bindRequest(c: Connection, req: PlanRequest): PlanRequest {
  if (c.transport.kind !== "http") return req;
  const base = new URL(c.transport.base);
  const prefix = base.origin + base.pathname.replace(/\/+$/, "");
  const abs = (s: string) => (/^https?:\/\//i.test(s) ? s : prefix + (s.startsWith("/") ? s : `/${s}`));
  if (typeof req.path === "string") return { ...req, path: abs(req.path) };
  const [first, ...rest] = req.path;
  return { ...req, path: typeof first === "string" ? [abs(first), ...rest] : [`${prefix}/`, ...req.path] };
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
  // A dot segment would climb out of the path the plan named, so the assembled path has none.
  if (path.split(/[?#]/)[0]?.split("/").some((sg) => /^(\.|%2e){1,2}$/i.test(sg))) return `${path} has a dot segment`;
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

// A mailbox's local part is case-sensitive to the mail system that holds it; only the domain is folded.
const mailbox = (a: string) => {
  const at = a.lastIndexOf("@");
  return at < 0 ? a : a.slice(0, at + 1) + a.slice(at + 1).toLowerCase();
};
const addresses = (list: Address[] | undefined): string[] =>
  (list ?? []).flatMap((a) => (a.group ? a.group.map((g) => g.address) : [a.address])).filter((a): a is string => typeof a === "string" && a !== "").map(mailbox);
const addressOf = (s: string) => mailbox((/<([^>]+)>/.exec(s)?.[1] ?? s).trim());
const lines = (t: string) => t.replace(/\r\n/g, "\n").trimEnd();
const RECIPIENTS = ["to", "cc", "bcc"];
/** The files an argument lists, or none when it lists none. */
const listed = (v: unknown): { name: string; sha256: string }[] => (Array.isArray(v) ? v.flatMap((f) => (isMap(f) && typeof f.name === "string" && typeof f.sha256 === "string" ? [{ name: f.name, sha256: f.sha256 }] : [])) : []);

/** One request decoded with the declared format, as the document its pointers read. A MIME message decodes to the
 *  header and text views `at` names. */
async function decode(v: Verify, req: PlanRequest, raw: string | undefined = typeof v.raw === "string" ? v.raw : undefined): Promise<{ doc: unknown; mime?: Awaited<ReturnType<typeof PostalMime.parse>> } | string> {
  const format = v.format;
  const type = (header(req.headers, "content-type") ?? "").toLowerCase();
  const parseMime = async (raw: Buffer) => {
    try {
      return { mime: await PostalMime.parse(raw) };
    } catch (err) {
      return `the message could not be read: ${errText(err)}`;
    }
  };
  switch (format) {
    case "json":
      // A bodiless request (a DELETE, a POST action) carries no content to check.
      if (req.body === undefined && req.body_base64 === undefined) return { doc: undefined };
      if (typeof req.body !== "object" || req.body === null || req.body_base64 !== undefined) return "a json request carries an object or array as `body`";
      if (type && !type.startsWith("application/json")) return `a json request is sent as application/json, not ${type}`;
      return { doc: req.body };
    case "related": {
      // multipart/related: a JSON metadata part, then one media part (a Drive upload).
      const boundary = /boundary="?([^";]+)"?/i.exec(header(req.headers, "content-type") ?? "")?.[1];
      if (!type.startsWith("multipart/related") || !boundary) return "a related request is sent as multipart/related with a boundary";
      if (req.body_base64 === undefined) return "a related request carries its parts as `body_base64`";
      // Exactly `--B CRLF part CRLF --B CRLF part CRLF --B--` (an optional CRLF after): one framing, so what is checked
      // is what Drive reads.
      const raw = Buffer.from(req.body_base64, "base64").toString("latin1");
      const open = `--${boundary}\r\n`;
      const mid = `\r\n--${boundary}\r\n`;
      const close = `\r\n--${boundary}--`;
      const end = raw.endsWith(`${close}\r\n`) ? raw.length - close.length - 2 : raw.endsWith(close) ? raw.length - close.length : -1;
      if (!raw.startsWith(open) || end < 0) return "a related body is framed by its boundary lines";
      const inner = raw.slice(open.length, end);
      const parts = inner.split(mid);
      if (parts.length !== 2 || parts.some((p) => p.includes(`--${boundary}`))) return "a related body has exactly a metadata part and a media part";
      const split = (p: string) => {
        const at = p.indexOf("\r\n\r\n");
        return at < 0 ? undefined : { head: p.slice(0, at).toLowerCase(), body: Buffer.from(p.slice(at + 4), "latin1") };
      };
      const [meta, media] = parts.map(split);
      if (!meta || !media || !/^content-type:\s*application\/json\b[^\r\n]*$/.test(meta.head)) return "a related body's first part is its JSON metadata, with one Content-Type header";
      if (!/^content-type:[^\r\n]+$/.test(media.head)) return "a related body's media part has one Content-Type header";
      try {
        return { doc: { metadata: JSON.parse(meta.body.toString("utf8")), media: media.body.toString("base64") } };
      } catch {
        return "a related body's metadata is not JSON";
      }
    }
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
      if (raw !== undefined) {
        // The message rides base64url in one field of a JSON body; no other field may carry text a person reads.
        if (!isMap(req.body) || req.body_base64 !== undefined) return "this mime request carries a JSON object body";
        if (type && !type.startsWith("application/json")) return `this mime request is sent as application/json, not ${type}`;
        const held = pointerGet(req.body, raw);
        if (typeof held !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(held)) return `${raw} holds the message as base64url`;
        const m = await parseMime(Buffer.from(held, "base64url"));
        return typeof m === "string" ? m : { ...m, doc: req.body };
      }
      // A tool with a route-scoped raw names none for this request, so its message could not be checked: its body must be the raw form.
      if (v.raw !== undefined) return `${req.method} ${req.path} carries a mime message on no route the tool declares`;
      if (!type.startsWith("message/rfc822")) return "a mime request is sent as message/rfc822";
      const bytes = req.body_base64 !== undefined ? Buffer.from(req.body_base64, "base64") : typeof req.body === "string" ? Buffer.from(req.body) : undefined;
      if (!bytes) return "a mime request carries the message as `body_base64` or a text `body`";
      const m = await parseMime(bytes);
      return typeof m === "string" ? m : { ...m, doc: undefined };
    }
    case "webpush":
      return "a webpush plan is a `webpush` result, not requests";
    default: {
      const never: never = format;
      return never;
    }
  }
}

// JSON and push values compare as the types they carry; a form field is text on the wire, so only it compares as text.
const same = (a: unknown, b: unknown, asText = false) => (asText && scalar(a) && scalar(b) ? String(a) === String(b) : isDeepStrictEqual(a, b));

/** A problem with the request against the signed args and the declaration, or undefined. */
/** Whether a recipient value is a reference to an opening request's answer at `via.answer` (see `checkPlan`). */
function viaRef(v: Verify, got: unknown, openers: ReadonlySet<number>): boolean {
  if (!v.via || !isMap(got) || Object.keys(got).length !== 1 || typeof got.$ref !== "string") return false;
  const m = /^(\d+)#(.*)$/.exec(got.$ref);
  return m !== null && openers.has(Number(m[1])) && m[2] === v.via.answer;
}

/** The body an opening request must carry exactly: the recipient argument at `via.at`, and nothing else. */
function openerBody(at: string, value: unknown): unknown {
  const keys = at.split("/").slice(1).map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"));
  return keys.reduceRight<unknown>((inner, k) => ({ [k]: inner }), value);
}

/** The `raw` body pointer for this request: a plain string applies everywhere; a list gives each route's own, and `undefined` (no
 *  listed route) leaves a bare action with no MIME to check. An unlisted request on a MIME tool then has no raw, which fails the check. */
function rawFor(v: Verify, req: PlanRequest, url: URL): string | undefined {
  if (typeof v.raw === "string") return v.raw;
  for (const r of v.raw ?? []) {
    if (typeof r === "string") return r;
    if (onRoute(r.route, req, url)) return r.at;
  }
  return undefined;
}

async function checkRequest(v: Verify, req: PlanRequest, args: Record<string, unknown>, url: URL, openers: ReadonlySet<number> = new Set()): Promise<string | undefined> {
  const names = Object.keys(req.headers ?? {}).map((k) => k.toLowerCase());
  if (new Set(names).size !== names.length) return "a header is named twice";
  for (const k of names) if (!PLAN_HEADERS.has(k)) return `header ${k} is the kernel's to set`;
  if (req.body !== undefined && req.body_base64 !== undefined) return "a request carries `body` or `body_base64`, not both";
  if (v.only?.query) for (const k of url.searchParams.keys()) if (!v.only.query.includes(k)) return `query parameter ${k} is not one the tool may send`;
  const d = await decode(v, req, rawFor(v, req, url));
  if (typeof d === "string") return d;
  // A MIME message is checked by its headers and text: recipient and content are its own. A message carried in a JSON body (Gmail's
  // `{ raw, threadId }`) also falls through to the body-field checks, where a pin binds a field such as the draft id it consumes.
  if (d.mime) return checkMime(v, d.mime, args, v.attachments !== undefined && onRoute(v.attachments.route, req, url) ? listed(args[v.attachments.arg]) : undefined) ?? (isMap(req.body) ? checkFields(v, d.doc, req, args, url, openers, true) : undefined);
  return checkFields(v, d.doc, req, args, url, openers);
}

/** The body-field checks (recipient, content, member, allowed, snapshot and fixed pins) against the request's decoded document. */
function checkFields(v: Verify, doc: unknown, req: PlanRequest, args: Record<string, unknown>, url: URL, openers: ReadonlySet<number> = new Set(), inMessage = false): string | undefined {
  const bodiless = req.body === undefined && req.body_base64 === undefined;
  // Inside the JSON body a MIME message is checked by its headers and text, so its recipients and content do not read the JSON fields.
  for (const [name, pt] of inMessage ? [] : [...recipients(v).map((p) => ["recipient", p] as const), ["content", v.content] as const]) {
    if (!pt || (pt.route !== undefined && !onRoute(pt.route, req, url))) continue;
    // Content the agent left out is sent nowhere: the request holds none at its place either.
    if (name === "content" && fieldAt(args, pt.arg) === undefined) {
      if (!bodiless && pointerGet(doc, pt.at) !== undefined) return `the content (${pt.at}) is in the request, and the agent gave no ${pt.arg}`;
      // A response reference could fill it in at send time, unsigned.
      if (hasRef(doc)) return `the agent gave no ${pt.arg}, so the request may hold no response reference that could fill it`;
      continue;
    }
    if (fieldAt(args, pt.arg) === undefined) {
      // An optional recipient list left out sends to no one there: the request says so with an empty list at its place, since
      // a vendor may fill an omitted one in (Graph's reply-all copies the original's Cc).
      if (name === "recipient" && pt.each !== undefined) {
        const held = pointerGet(doc, pt.at);
        if (Array.isArray(held) && held.length === 0) continue;
        if (held === undefined) return `${name}: the agent gave no ${pt.arg}, so the request must hold an empty list at ${pt.at}`;
      }
      return `${name}: the tool has no argument ${pt.arg}`;
    }
    const got = pointed(doc, pt);
    if (name === "recipient" && viaRef(v, got, openers)) continue;
    if (!same(got, fieldAt(args, pt.arg), v.format === "form")) return `the ${name} in the request (${pt.at}) is not the argument ${pt.arg} the agent gave`;
    // A response reference inside a checked value is replaced at send time, so what was checked is not what is sent;
    // the one exception is a recipient the vendor resolved from the argument itself (`via`).
    if (hasRef(got) && !(name === "recipient" && viaRef(v, got, openers))) return `the ${name} (${pt.at}) may not hold a response reference`;
  }
  if (v.only?.body && isMap(doc)) for (const k of Object.keys(doc)) if (!v.only.body.some((f) => (typeof f === "string" ? f === k : f.at === k && onRoute(f.route, req, url)))) return `body field ${k} is not one the tool may send`;
  for (const pt of v.member ?? []) {
    // A member pointer with a route binds only that route's requests (a tool that sends one of two shapes); `when` only while the argument is given.
    if (pt.route !== undefined && !onRoute(pt.route, req, url)) continue;
    if (pt.when !== undefined && !Object.hasOwn(args, pt.when)) continue;
    const got = pointerGet(doc, pt.at);
    if (got === undefined && pt.required) return `the request leaves out ${pt.at}, which must be the argument ${pt.arg}`;
    if (got === undefined) continue;
    const arg = args[pt.arg];
    const form = v.format === "form";
    if (!(Array.isArray(arg) ? arg.some((x) => same(x, got, form)) : same(arg, got, form))) return `${pt.at} is not one of the argument ${pt.arg} the agent gave`;
  }
  for (const [at, patterns] of Object.entries(v.allowed ?? {})) {
    const got = pointerGet(doc, at);
    if (got === undefined) continue;
    const items = Array.isArray(got) ? got : [got];
    const fits = (x: unknown) => scalar(x) && patterns.some((p) => new RegExp(`^(?:${p})$`).test(String(x)));
    if (!items.every(fits)) return `${at} holds a value the tool may not set`;
  }
  // A pin holds on every request that carries content: `?name` is a query parameter (text on the wire), anything else a
  // pointer into the body. A bodiless request (a DELETE, a POST action) creates nothing a pin could guard.
  if (bodiless) return undefined;
  return checkPins(v, doc, url);
}

/** The body pins and `fixed_when`, for a JSON body or a MIME message held in one (whose shape another field checks). */
function checkPins(v: Verify, doc: unknown, url: URL): string | undefined {
  if (v.fixed_when) {
    const sel = pointerGet(doc, v.fixed_when.at);
    // The condition is decided now, so the body may not wait on a value an earlier response fills in at send time.
    if (hasRef(doc)) return `${v.fixed_when.at} decides which pins hold, so the body may hold no response reference`;
    if (!v.fixed_when.in.some((x) => same(sel, x, v.format === "form"))) return undefined;
  }
  for (const [at, want] of Object.entries(v.fixed ?? {})) {
    if (at.startsWith("?")) {
      // The URL as it will be sent: a parameter written into the path counts too, and exactly once.
      const got = url.searchParams.getAll(at.slice(1));
      if (got.length !== 1 || got[0] !== String(want)) return `query parameter ${at.slice(1)} must be ${JSON.stringify(String(want))}, once, in the request`;
    } else if (!same(pointerGet(doc, at), want, v.format === "form")) return `${at} must be ${JSON.stringify(want)} in the request`;
  }
  return undefined;
}

function checkMime(v: Verify, m: Awaited<ReturnType<typeof PostalMime.parse>>, args: Record<string, unknown>, files: { name: string; sha256: string }[] | undefined): string | undefined {
  // The reader sees the html part, so a message may carry only the text the check read.
  if (m.html) return "a mime message carries a text part only: an html part is not what was checked";
  const sent = m.attachments ?? [];
  if (sent.length && files === undefined) return "a mime message carries no attachments";
  // Where files are allowed, they are exactly the ones the arguments list (what the reviewer was shown): name and bytes, in order.
  if (files !== undefined && (sent.length !== files.length || sent.some((a, i) => a.filename !== files[i]!.name || createHash("sha256").update(typeof a.content === "string" ? a.content : new Uint8Array(a.content)).digest("hex") !== files[i]!.sha256))) return "the message's attachments are not the files its arguments list";
  const headerOf = (name: string) => m.headers.find((h) => h.key === name.toLowerCase())?.value;
  const count = (name: string) => m.headers.filter((h) => h.key === name.toLowerCase()).length;
  // One text/plain part: a multipart message could show its reader an alternative the check never compared. Where attachments are
  // allowed, a multipart/mixed message is that part followed by files, and its text is the one compared.
  const type = headerOf("content-type") ?? "text/plain";
  if (!(sent.length ? /^multipart\/mixed\b/i : /^text\/plain\b/i).test(type)) return sent.length ? "a message with attachments is multipart/mixed" : "a mime message is a single text/plain part";
  // Where replies go is part of who the message reaches: only a pinned Reply-To may be set.
  if (count("reply-to") > 0 && !Object.keys(v.fixed ?? {}).some((k) => k.toLowerCase() === "reply-to")) return "the message has a Reply-To the tool does not declare";
  for (const h of [...RECIPIENTS, "from", "subject", "reply-to", "content-type", "content-transfer-encoding"]) if (count(h) > 1) return `the message has the ${h} header more than once`;
  const want = new Set<string>();
  for (const [name, pt] of [...recipients(v).map((p) => ["recipient", p] as const), ["content", v.content] as const]) {
    if (!pt) continue;
    // An optional recipient list left out: its header must be absent (checked below with the undeclared ones).
    if (name === "recipient" && fieldAt(args, pt.arg) === undefined && Array.isArray(v.recipient)) continue;
    if (fieldAt(args, pt.arg) === undefined) return `${name}: the tool has no argument ${pt.arg}`;
    const arg = fieldAt(args, pt.arg);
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
  for (const h of RECIPIENTS) if (!want.has(h) && count(h) > 0) return `the message has a ${h} header the agent did not name`;
  return undefined;
}

// Every string a request body holds, at any depth.
const leaves = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(leaves) : isMap(v) ? Object.values(v).flatMap(leaves) : []);

/** The problem with a plan against the tool's declaration and the signed args, or undefined when it renders what was
 *  signed. A `refs` problem is a plan the executor could never complete. */
export async function checkPlan(c: Connection, o: { tool: Tool; plan: Plan; args: unknown; allowHttp: boolean }): Promise<string | undefined> {
  const { tool, plan, args } = o;
  const verify = tool.verify;
  if (!verify) return "the tool declares no `verify`, so what it plans cannot be checked";
  if (!isMap(args)) return "the arguments are not an object";
  const signs = tool.signs;
  if (signs !== undefined && verify.content?.arg !== signedPaths(signs)[0]) return `a signing tool's verify.content must name its first signed field ${signedPaths(signs)[0]}`;
  // A clipped body could cut the signature off: only an unsigned push clips.
  if (signs !== undefined && verify.content?.clip) return "a signing tool's content is sent whole: it declares no clip";
  if ("webpush" in plan) {
    // A push endpoint is not one of the connection's hosts, so the connection may hold no credential to send there.
    if (c.transport.kind !== "http" || c.transport.auth.kind !== "none") return "a webpush goes out on a connection with `auth: { kind: none }`";
    if (verify.format !== "webpush") return `the tool declares verify.format ${verify.format}, and its plan is a webpush`;
    const doc = { subscription: plan.webpush.subscription, payload: plan.webpush.payload };
    for (const [name, pt] of [...recipients(verify).map((p) => ["recipient", p] as const), ["content", verify.content] as const]) {
      if (!pt) continue;
      if (fieldAt(args, pt.arg) === undefined) return `${name}: the tool has no argument ${pt.arg}`;
      const arg = fieldAt(args, pt.arg);
      const want = name === "content" && verify.content?.clip && typeof arg === "string" ? clipText(arg, verify.content.clip) : arg;
      if (!same(pointerGet(doc, pt.at), want)) return `the ${name} of the push (${pt.at}) is not the argument ${pt.arg} the agent gave`;
    }
    for (const [at, want] of Object.entries(verify.fixed ?? {})) if (!same(pointerGet(doc, at), want)) return `${at} must be ${JSON.stringify(want)} in the push`;
    return undefined;
  }
  if (verify.format === "webpush") return "the tool declares verify.format webpush, and its plan is requests";
  // The requests that open a recipient (`via`): each must be on the via route, carry exactly the recipient argument, and
  // be what a later request's recipient refers to; it is checked here and nowhere else.
  const openers = new Set<number>();
  if (verify.via) {
    const pt = recipients(verify)[0];
    for (const [j, req] of plan.requests.entries()) {
      const target = targetOf(c, req, { allowHttp: o.allowHttp });
      if (typeof target === "string" || !new RegExp(`^(?:${verify.via.route})$`).test(`${req.method} ${target.pathname}`)) continue;
      if (!pt || recipients(verify).length !== 1) return "a tool with `via` names exactly one recipient";
      if (Object.keys(req.headers ?? {}).some((k) => !PLAN_HEADERS.has(k.toLowerCase())) || req.body_base64 !== undefined || target.search) return `request ${j}: an opening request carries only its body`;
      if (!same(req.body, openerBody(verify.via.at, fieldAt(args, pt.arg)))) return `request ${j}: an opening request carries exactly the argument ${pt.arg} at ${verify.via.at}`;
      openers.add(j);
    }
    for (const j of openers) if (!plan.requests.some((r, i) => i > j && viaRef(verify, pointerGet(r.body, pt?.at ?? ""), openers))) return `request ${j}: an opening request must be what a later request's recipient refers to`;
  }
  if (verify.requests !== undefined && plan.requests.length !== verify.requests) return `the plan holds ${plan.requests.length} request(s), and the tool sends exactly ${verify.requests}`;
  if (signs !== undefined && plan.requests.length === 0) return "a signing tool sends its signed text, so its plan cannot be empty";
  const scoped = new Set([...recipients(verify), ...(verify.content ? [verify.content] : [])].filter((pt) => pt.route !== undefined && fieldAt(args, pt.arg) !== undefined));
  const hasExpect = plan.requests.some((q) => q.expect !== undefined);
  for (const [i, req] of plan.requests.entries()) {
    // A plan with read-backs is one write then GETs that each prove it wrote (a batch names one thread per read-back): a
    // read-back is a GET after the write, and the plan holds no second write, so every fact a GET proves covers all of it.
    if (hasExpect && i > 0 && req.method !== "GET") return `request ${i}: a plan with read-backs holds its one write, then GETs`;
    if (req.expect !== undefined && (req.method !== "GET" || i === 0)) return `request ${i}: a read-back is a GET after the plan's one write, never the write itself`;
    if (openers.has(i)) continue;
    for (const ref of refsOf(req)) {
      const at = refIndex(ref);
      if (at === undefined || at >= i) return `request ${i}: ${ref} must name an earlier request ("<index>#<pointer>")`;
    }
    // A response value may fill a path segment, never the host: the origin must be written out before the first reference.
    if (Array.isArray(req.path) && req.path.some((x) => typeof x !== "string") && typeof req.path[0] === "string" && /^https?:\/\//i.test(req.path[0])) {
      const literal = req.path.slice(0, req.path.findIndex((x) => typeof x !== "string") < 0 ? undefined : req.path.findIndex((x) => typeof x !== "string")).join("");
      if (!/^https?:\/\/[^/?#]+\//i.test(literal)) return `request ${i}: a response reference may not fill the host`;
    }
    const target = targetOf(c, req, { allowHttp: o.allowHttp });
    if (typeof target === "string") return `request ${i}: ${target}`;
    // The routes a tool may write to: its review and access are decided from its name, so it may reach only its own.
    const route = `${req.method} ${target.pathname}`;
    const open = (r: NonNullable<Verify["routes"]>[number]) => {
      if (typeof r === "string") return true;
      const when = r.when;
      if (!when) return true;
      if ("present" in when) return Object.hasOwn(args, when.present);
      if ("absent" in when) return !Object.hasOwn(args, when.absent);
      return Object.hasOwn(args, when.arg) && when.in.some((x) => same(args[when.arg], x));
    };
    if (verify.routes && !verify.routes.some((r) => open(r) && new RegExp(`^(?:${typeof r === "string" ? r : r.route})$`).test(route))) return `request ${i}: ${route} is not one of the tool's routes for these arguments`;
    for (const pin of verify.path ?? []) {
      if (pin.route !== undefined && !onRoute(pin.route, req, target)) continue;
      const got = target.pathname.split("/")[pin.at];
      const arg = fieldAt(args, pin.arg);
      if (arg === undefined) return `request ${i}: the tool has no argument ${pin.arg}`;
      let decoded = got;
      try {
        decoded = got === undefined ? undefined : decodeURIComponent(got);
      } catch {
        return `request ${i}: path segment ${pin.at} is not a decoded value`;
      }
      if (decoded === undefined || String(arg) !== decoded) return `request ${i}: path segment ${pin.at} is not the argument ${pin.arg} the agent gave`;
    }
    const bad = await checkRequest(verify, req, args, target, openers);
    if (bad) return `request ${i}: ${bad}`;
    for (const pt of scoped) if (pt.route !== undefined && onRoute(pt.route, req, target)) scoped.delete(pt);
  }
  // The other signed fields (a review's line comments) have no pointer of their own: each signed text is one of the request
  // bodies' strings, one for one, so a rendered comment cannot be swapped for unsigned text.
  if (signs !== undefined) {
    const sent = plan.requests.flatMap((r) => leaves(r.body));
    for (const path of signedPaths(signs).slice(1)) {
      for (const at of expandField(args, path)) {
        const text = fieldAt(args, at);
        const i = typeof text === "string" ? sent.indexOf(text) : -1;
        if (i < 0) return `the signed text at ${at} is not in the request`;
        sent.splice(i, 1);
      }
    }
  }
  // A route-scoped pointer the agent gave holds somewhere: the signed words, or the named people, are in the plan.
  for (const pt of scoped) return `${pt.arg} is given, and no request is on ${pt.route ?? ""}`;
  return undefined;
}

/** The request for a push: encrypted for the subscription (RFC 8291 aes128gcm) with the VAPID header (RFC 8292) signed by
 *  the vault's key. Made at send time, so the stored intent carries neither key and a retried intent hashes the same. */
export function pushRequest(p: z.infer<typeof Webpush>, sub: { endpoint: string; p256dh: string; auth: string }, vapid: { subject: string; publicKey: string; privateKey: string }): { url: string; headers: Record<string, string>; body: Buffer } {
  const d = generateRequestDetails(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    JSON.stringify(p.payload ?? null),
    { TTL: p.ttl_s ?? 86_400, urgency: p.urgency ?? "normal", contentEncoding: "aes128gcm", vapidDetails: vapid },
  ) as { endpoint: string; headers: Record<string, string | number>; body: Buffer | null }; // as: @types/web-push declares the details as `object`
  if (!d.body) throw new Error("web push produced no body");
  return { url: d.endpoint, headers: Object.fromEntries(Object.entries(d.headers).map(([k, v]) => [k.toLowerCase(), String(v)])), body: d.body };
}
