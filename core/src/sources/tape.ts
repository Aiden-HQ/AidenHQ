import { canonicalJson, type Json } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { MASK, maskSecrets } from "./mask.ts";

// Vendor traffic tapes for the replay gate. A tape is NDJSON, one `{ key, req, res }` line per vendor exchange, in call
// order (gzipped when its path ends in .gz). `openTape` is the generic recorder and player: a seam (the kernel's HTTP
// request here; other seams wrap it the same way) names each call by a key, and a replay answers each key with its
// recorded answers in order. Recording is read-only by construction: it only wraps the calls the source already makes.

// `inOrder` (replay): a tool's first read also waits for every line recorded before its own first, so concurrent callers (a source's scopes) meet the
// vendor in the order the recording did, not the order a faster replay lets them race into.
export type TapeMode = { record: string } | { replay: string; inOrder?: boolean; waitMs?: number };
export type Tape = {
  // `key` is the seam's own, already free of secrets (`requestKey` masks the URL structurally): it is written as given.
  // Records `live()`'s answer under `key`, or (replaying) answers with the next one recorded under it.
  // `keep`, when given, is what of the live answer is written (the caller still gets the whole live answer).
  call(key: string, req: Json, live: () => Promise<Json>, keep?: (res: Json) => Json): Promise<Json>;
  // Masks in one string value every value this recording has masked so far, so a value an answer carried (a page token, a signed
  // link) keys the request that sends it back exactly as a replayed mapper, which only ever saw the mask, sends it. A
  // replay masks nothing here: its answers already carry the masks. Masked values share their key: order tells them apart.
  subst(text: string): string;
  // Keys recorded but never asked for (replaying): a mapper that skips a request legacy made shows here.
  unused(): string[];
  // Writes a recording; a replay has nothing to write.
  close(): void;
};

const Line = z.object({ key: z.string(), req: z.unknown(), res: z.unknown() });

// A member named like a credential (the capture's rule, without its whole-`headers` redaction: a tape keeps the vendor's
// caching headers) is redacted whole, whatever its value looks like.
const SECRET_KEY = /authori[sz]ation|cookie|passw|secret|credential|api[_-]?key|private[_-]?key|bearer|^(?:access_|refresh_|auth_|id_)?token$/i;

// Values shorter than this are never tracked as secrets: they are ordinary words ("false", "none") as often as not, and
// a short secret sent back by a replayed mapper misses its recorded answer loudly.
const TRACKED = 8;

// Replaces each value of `values` in `text` with the mask, in its plain and its JSON-escaped spelling, longest first (a
// short one may sit inside a longer one). Text is never re-serialized, so a vendor's numbers and spelling stay exact.
function replaceValues(text: string, values: Iterable<string>): string {
  let out = text;
  for (const m of [...values].filter((x) => x.length >= TRACKED).sort((x, y) => y.length - x.length)) {
    out = out.split(m).join(MASK);
    const escaped = JSON.stringify(m).slice(1, -1);
    if (escaped !== m) out = out.split(escaped).join(MASK);
  }
  return out;
}

type Found = (original: string) => void;

// Every string leaf masked (a string holding JSON has its credentials found as JSON, then is masked as text), keys too,
// and every credential-named member masked whole; numbers, booleans and structure kept. `found` hears each original
// value masked.
export function scrub(v: Json, key = "", found?: Found): Json {
  if (v !== null && v !== "" && SECRET_KEY.test(key)) {
    leaves(v, found);
    return MASK;
  }
  if (typeof v === "string") return scrubText(v, found);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, key, found));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [maskSecrets(k, found), typeof x === "string" ? member(k, x, found) : scrub(x, k, found)]));
}

// Every string under a credential-named member is a secret, however deep.
function leaves(v: Json, found?: Found): void {
  if (typeof v === "string") found?.(v);
  else if (typeof v === "number") found?.(String(v));
  else if (Array.isArray(v)) for (const x of v) leaves(x, found);
  else if (v !== null && typeof v === "object") for (const x of Object.values(v)) leaves(x, found);
}

// A string member is masked as `name=value`, as text would be (`"next_token": "…"` masks its value), unless its name
// alone already says it is a credential.
function member(k: string, v: string, found?: Found): Json {
  const s = scrub(v, k, found);
  if (typeof s !== "string" || s !== maskSecrets(v)) return s;
  const pair = maskSecrets(`${k}=${v}`, found);
  return pair.startsWith(`${k}=`) ? pair.slice(k.length + 1) : MASK;
}

// Text that holds JSON: its credential-named and secret-shaped members are found by walking the JSON, then replaced in
// the text itself (never re-serialized), then the text is masked as text.
function scrubText(text: string, found?: Found): string {
  const inner = /^\s*[[{]/.test(text) ? jsonOf(text) : undefined;
  if (inner === undefined || inner === null || typeof inner !== "object") return maskSecrets(text, found);
  const local = new Set<string>();
  scrub(inner, "", (original) => {
    local.add(original);
    found?.(original);
  });
  // A credential-named member's own value is masked where it stands, at any length; other found values by replacing them.
  const replaced = replaceValues(maskMembers(text, inner), local);
  // A value the text spells another way (`\/`, `\uXXXX`), or a short one nested deeper under a credential name, survives:
  // then the JSON is written out again, exactness yielding to the mask.
  const left = jsonOf(replaced);
  if (left === undefined || survives(left, local) || !membersMasked(left)) return maskSecrets(JSON.stringify(scrub(inner, "", found)), found);
  return maskSecrets(replaced, found);
}

// The credential-named keys `v` holds, however deep.
function secretKeys(v: Json, into = new Set<string>()): Set<string> {
  if (v === null || typeof v !== "object") return into;
  for (const [k, x] of Array.isArray(v) ? v.map((x): [string, Json] => ["", x]) : Object.entries(v)) {
    if (SECRET_KEY.test(k)) into.add(k);
    secretKeys(x, into);
  }
  return into;
}

// Each credential-named member's string or number value replaced with the mask in the text itself.
function maskMembers(text: string, inner: Json): string {
  let out = text;
  for (const k of secretKeys(inner)) {
    const name = JSON.stringify(k).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(${name}\\s*:\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|-?\\d[\\d.eE+-]*)`, "g"), (_m, head: string) => `${head}${JSON.stringify(MASK)}`);
  }
  return out;
}

// Whether every credential-named member of `v` is masked (or empty).
function membersMasked(v: Json): boolean {
  if (v === null || typeof v !== "object") return true;
  return (Array.isArray(v) ? v.map((x): [string, Json] => ["", x]) : Object.entries(v)).every(([k, x]) => (SECRET_KEY.test(k) && x !== null && x !== "" ? x === MASK || (typeof x === "object" && !hasLeaf(x)) : membersMasked(x)));
}

// Whether a structure under a credential name still holds a string or number.
function hasLeaf(v: Json): boolean {
  if (typeof v === "string") return v !== MASK;
  if (typeof v === "number") return true;
  if (v === null || typeof v !== "object") return false;
  return (Array.isArray(v) ? v : Object.values(v)).some(hasLeaf);
}

// Whether any value of `values` (of at least TRACKED characters) is still readable in `v`.
function survives(v: Json, values: Set<string>): boolean {
  if (typeof v === "string" || typeof v === "number") {
    const s = String(v);
    return [...values].some((m) => m.length >= TRACKED && s.includes(m));
  }
  if (v === null || typeof v !== "object") return false;
  return (Array.isArray(v) ? v : Object.values(v)).some((x) => survives(x, values));
}

function jsonOf(text: string): Json | undefined {
  try {
    return JsonValue.safeParse(JSON.parse(text)).data;
  } catch {
    // ignore: text that only looks like JSON is masked as text.
    return undefined;
  }
}

const same = (s: string) => s;
// Applies `f` to every string a value holds.
function deep(v: Json, f: (s: string) => string): Json {
  if (typeof v === "string") return f(v);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => deep(x, f));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x, f)]));
}

// A URL as a tape names it: each parameter masked on its own, as `name=value` (so a masked token never swallows the
// parameters after it), a credential-named parameter masked whole, and each path segment masked in its decoded form.
// `subst` is the recording's (Tape.subst).
function maskUrl(href: string, subst: (s: string) => string = same): string {
  const u = new URL(href);
  const params = [...u.searchParams].map(([k, raw]) => {
    const v = subst(raw);
    if (SECRET_KEY.test(k)) return [k, MASK];
    const pair = maskSecrets(`${k}=${v}`);
    return [k, pair.startsWith(`${k}=`) ? pair.slice(k.length + 1) : MASK];
  });
  u.search = new URLSearchParams(params).toString();
  const segment = (seg: string) => {
    let plain: string;
    try {
      plain = decodeURIComponent(seg);
    } catch {
      // ignore: a segment that is not valid percent-encoding is matched as written.
      return maskSecrets(subst(seg));
    }
    const out = maskSecrets(subst(plain));
    // A masked segment has one spelling, however it was sent (`%5Bsecret%20masked%5D`).
    return out === plain && !out.includes(MASK) ? seg : encodeURIComponent(out);
  };
  u.pathname = u.pathname.split("/").map(segment).join("/");
  return u.href;
}

// A request body as the tape matches it: a form body value by value (by its content type), any other body as text.
function bodyText(body: Buffer, headers: Record<string, string>, f: (s: string) => string): string {
  const text = body.toString("utf8");
  const form = Object.entries(headers).some(([k, v]) => k.toLowerCase() === "content-type" && v.startsWith("application/x-www-form-urlencoded"));
  return form ? new URLSearchParams([...new URLSearchParams(text)].map(([k, x]) => [k, SECRET_KEY.test(k) ? MASK : f(x)])).toString() : f(text);
}

function readTape(path: string): { key: string; req: Json; res: Json }[] {
  const raw = readFileSync(path);
  const text = (path.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const p = Line.parse(JSON.parse(l));
      return { key: p.key, req: JsonValue.parse(p.req), res: JsonValue.parse(p.res) };
    });
}

const JsonValue: z.ZodType<Json> = z.lazy(() => z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(JsonValue), z.record(z.string(), JsonValue)]));

export function openTape(mode: TapeMode): Tape {
  if ("record" in mode) {
    const lines: string[] = [];
    // Every value masked so far (of at least TRACKED characters), masked again wherever it comes back.
    const masked = new Set<string>();
    const found = (original: string) => {
      if (original.length >= TRACKED) masked.add(original);
    };
    const subst = (text: string) => replaceValues(text, masked);
    return {
      subst,
      async call(key, req, live, keep) {
        // The line's place is taken when the call starts, so two calls under one key replay in the order they were made.
        const at = lines.push("") - 1;
        try {
          const res = await live();
          // The answer is scrubbed first (what it masks joins `masked`); then any masked value is masked wherever it appears.
          const answer = scrub(keep ? keep(res) : res, "", found);
          lines[at] = JSON.stringify({ key, req: scrub(deep(req, subst), "", found), res: deep(answer, subst) });
          return res;
        } catch (err) {
          lines[at] = "";
          throw err;
        }
      },
      unused: () => [],
      close() {
        mkdirSync(dirname(mode.record), { recursive: true, mode: 0o700 });
        const text = Buffer.from(lines.filter((l) => l).map((l) => `${l}\n`).join(""));
        writeFileSync(mode.record, mode.record.endsWith(".gz") ? gzipSync(text) : text, { mode: 0o600 });
      },
    };
  }
  const lines = readTape(mode.replay).map((l) => ({ ...l, taken: false }));
  const turns = new Set<() => void>();
  const next = (key: string) => lines.findIndex((l) => !l.taken && l.key === key);
  // What a call at `at` still waits for: only a tool's FIRST read is held, until every line recorded before that tool's first one
  // was asked. Lines of one tool are never ordered among themselves (their arguments name them, and a queue's tie order is not
  // recorded), so that one rule keeps a scope that reads what another stored from starting before the other did.
  const before = (at: number) => {
    const t = tool(lines[at]?.key ?? "");
    if (lines.some((l) => l.taken && tool(l.key) === t)) return -1;
    const first = lines.findIndex((l) => tool(l.key) === t);
    return lines.findIndex((l, i) => i < first && !l.taken);
  };
  return {
    subst: same,
    async call(key) {
      let at = next(key);
      if (at < 0) throw new Error(`the tape has no recorded answer for ${key}`);
      if (mode.inOrder) {
        // Bounded: a recorded line the replay never asks for would hold every later call, so that fails loudly, naming it.
        const limit = mode.waitMs ?? ORDER_WAIT_MS;
        const deadline = Date.now() + limit;
        while (before(at) >= 0) {
          const left = deadline - Date.now();
          const held = lines[before(at)]?.key;
          if (left <= 0) throw new Error(`the tape replays in recorded order: ${key} waited ${limit} ms for ${held} to be asked first`);
          await new Promise<void>((done) => {
            const t = setTimeout(() => { turns.delete(wake); done(); }, left);
            const wake = () => { clearTimeout(t); turns.delete(wake); done(); };
            turns.add(wake);
          });
          // Another caller may have taken this line's turn while it waited: look again.
          at = next(key);
          if (at < 0) throw new Error(`the tape has no recorded answer for ${key}`);
        }
      }
      const line = lines[at];
      if (!line) throw new Error(`the tape has no recorded answer for ${key}`);
      line.taken = true;
      for (const wake of [...turns]) wake();
      return line.res;
    },
    unused: () => lines.filter((l) => !l.taken).map((l) => l.key),
    close: () => undefined,
  };
}

const ORDER_WAIT_MS = 20_000;
// A tool read's key is `tool <connection>.<tool> args:<digest>`.
const tool = (key: string) => key.replace(/ args:[0-9a-f]+$/, "");

// The kernel's HTTP request, as the module host's network policy makes it: the seam below credential injection and
// GraphQL expansion, so a tape holds the wire request a vendor saw and serves a ported module and the legacy one alike.
type RequestOpts = { method: string; headers: Record<string, string>; body?: Buffer; onData?(chunk: string): void };
type Answered = { status: number; headers: Record<string, string>; body: Buffer };

// The request headers a tape keeps: content negotiation, caching and versions. Credentials are never kept. The ones that
// change what the vendor answers (a range, a conditional request) are part of the key.
const KEPT = new Set(["accept", "content-type", "if-none-match", "if-modified-since", "range"]);
const KEYED = ["if-modified-since", "if-none-match", "range"];
const kept = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => KEPT.has(k.toLowerCase()) || /-version$/i.test(k)).map(([k, v]) => [k.toLowerCase(), v]));
// A tape holds text: a binary body fails loudly instead of being written unscrubbed.
const text = (b: Buffer, what: string): string => {
  const s = b.toString("utf8");
  if (!Buffer.from(s, "utf8").equals(b)) throw new Error(`a binary ${what} is not taped`);
  return s;
};
const Answer = z.object({ status: z.number(), headers: z.record(z.string(), z.string()), body: z.string() });

// One request's key, the same for the kernel's request and a legacy `fetch`: method, masked URL, the headers that change
// the answer and (when it has one) a digest of its body.
export function requestKey(method: string, url: string, headers: Record<string, string>, body?: Buffer, subst: (s: string) => string = same): string {
  const h = kept(headers);
  const conditional = KEYED.filter((k) => h[k] !== undefined).map((k) => ` ${k}:${maskSecrets(subst(h[k] ?? ""))}`).join("");
  // The body is digested as the tape writes it (masked), so a replayed mapper that sends back a masked value matches.
  return `${method} ${maskUrl(url, subst)}${conditional}${body?.length ? ` body:${createHash("sha256").update(maskSecrets(bodyText(body, headers, subst))).digest("hex").slice(0, 16)}` : ""}`;
}

// Wraps the kernel's request with a tape: recording, the real request runs, its caller gets the whole answer and the tape
// keeps it without the cookies the vendor set; replaying, no request leaves and an unrecorded one fails, naming it. A
// streamed request (SSE) is never taped: push sources replay their envelopes.
export function withTape<O extends RequestOpts>(request: (url: URL, o: O) => Promise<Answered>, tape: Tape): (url: URL, o: O) => Promise<Answered> {
  return async (url, o) => {
    if (o.onData) throw new Error("a streamed request is not taped: push sources replay their envelopes");
    // Written in the form its key reads: values masked earlier are masked here too.
    if (o.body) text(o.body, "request body");
    const headers = Object.fromEntries(Object.entries(kept(o.headers)).map(([k, v]) => [k, tape.subst(v)]));
    const req: Json = { method: o.method, url: maskUrl(url.href, tape.subst), headers, ...(o.body ? { body: bodyText(o.body, o.headers, tape.subst) } : {}) };
    const res = Answer.parse(
      await tape.call(
        requestKey(o.method, url.href, o.headers, o.body, tape.subst),
        req,
        async () => {
          const r = await request(url, o);
          return { status: r.status, headers: r.headers, body: text(r.body, "response body") };
        },
        (live) => {
          const a = Answer.parse(live);
          return { ...a, headers: Object.fromEntries(Object.entries(a.headers).filter(([k]) => k.toLowerCase() !== "set-cookie")) };
        },
      ),
    );
    return { status: res.status, headers: res.headers, body: Buffer.from(res.body, "utf8") };
  };
}

// A module's read of its own connection's tool (`HostApi.tools.call`): the seam MCP-backed sources read through, which
// `withTape` never sees. A call is named by its tool and a digest of its arguments as the tape writes them (masked), so a
// replayed mapper that sends back a masked page token matches; a replay answers each call with the next one recorded under
// its key and an unrecorded call fails, naming it.
export type ToolRead = (connection: string, tool: string, args: unknown) => Promise<unknown>;
export function withToolTape(read: ToolRead, tape: Tape): ToolRead {
  return async (connection, tool, args) => {
    const written = scrub(JsonValue.parse(args ?? null));
    const digest = createHash("sha256").update(tape.subst(canonicalJson(written))).digest("hex").slice(0, 16);
    // The recorder sees the arguments as sent, so a credential among them is tracked and masked where a vendor echoes it.
    const answer = await tape.call(`tool ${connection}.${tool} args:${digest}`, { connection, tool, args: JsonValue.parse(args ?? null) }, async () => JsonValue.parse(await read(connection, tool, args)));
    return answer;
  };
}
