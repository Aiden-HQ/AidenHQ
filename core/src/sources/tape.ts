import type { Json } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { maskSecrets } from "./mask.ts";

// Vendor traffic tapes for the replay gate. A tape is NDJSON, one `{ key, req, res }` line per vendor exchange, in call
// order (gzipped when its path ends in .gz). `openTape` is the generic recorder and player: a seam (the kernel's HTTP
// request here; other seams wrap it the same way) names each call by a key, and a replay answers each key with its
// recorded answers in order. Recording is read-only by construction: it only wraps the calls the source already makes.

export type TapeMode = { record: string } | { replay: string };
export type Tape = {
  // `key` is the seam's own, already free of secrets (`requestKey` masks the URL structurally): it is written as given.
  // Records `live()`'s answer under `key`, or (replaying) answers with the next one recorded under it.
  // `keep`, when given, is what of the live answer is written (the caller still gets the whole live answer).
  call(key: string, req: Json, live: () => Promise<Json>, keep?: (res: Json) => Json): Promise<Json>;
  // Keys recorded but never asked for (replaying): a mapper that skips a request legacy made shows here.
  unused(): string[];
  // Writes a recording; a replay has nothing to write.
  close(): void;
};

const Line = z.object({ key: z.string(), req: z.unknown(), res: z.unknown() });

// A member named like a credential (the capture's rule, without its whole-`headers` redaction: a tape keeps the vendor's
// caching headers) is redacted whole, whatever its value looks like.
const SECRET_KEY = /authori[sz]ation|cookie|passw|secret|credential|api[_-]?key|private[_-]?key|bearer|^(?:access_|refresh_|auth_|id_)?token$/i;

// Every string leaf masked, keys too, and every credential-named member redacted; numbers, booleans and structure kept.
export function scrub(v: Json, key = ""): Json {
  if (v !== null && v !== "" && SECRET_KEY.test(key)) return "[redacted]";
  if (typeof v === "string") return maskSecrets(v);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [maskSecrets(k), scrub(x, k)]));
}

// A URL as a tape names it: each query value masked on its own (so a masked token never swallows the parameters after
// it) and a credential-named parameter redacted.
export function maskUrl(href: string): string {
  const u = new URL(href);
  const params = [...u.searchParams].map(([k, v]) => [k, SECRET_KEY.test(k) ? "[redacted]" : maskSecrets(v)]);
  u.search = new URLSearchParams(params).toString();
  u.pathname = maskSecrets(u.pathname);
  return u.href;
}

export function readTape(path: string): { key: string; req: Json; res: Json }[] {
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
    return {
      async call(key, req, live, keep) {
        const res = await live();
        lines.push(JSON.stringify({ key, req: scrub(req), res: scrub(keep ? keep(res) : res) }));
        return res;
      },
      unused: () => [],
      close() {
        mkdirSync(dirname(mode.record), { recursive: true, mode: 0o700 });
        const text = Buffer.from(lines.map((l) => `${l}\n`).join(""));
        writeFileSync(mode.record, mode.record.endsWith(".gz") ? gzipSync(text) : text, { mode: 0o600 });
      },
    };
  }
  const queue = new Map<string, Json[]>();
  for (const l of readTape(mode.replay)) queue.set(l.key, [...(queue.get(l.key) ?? []), l.res]);
  return {
    async call(key) {
      const next = queue.get(key)?.shift();
      if (next === undefined) throw new Error(`the tape has no recorded answer for ${key}`);
      return next;
    },
    unused: () => [...queue].flatMap(([k, rest]) => rest.map(() => k)),
    close: () => undefined,
  };
}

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
export function requestKey(method: string, url: string, headers: Record<string, string>, body?: Buffer): string {
  const h = kept(headers);
  const conditional = KEYED.filter((k) => h[k] !== undefined).map((k) => ` ${k}:${h[k] ?? ""}`).join("");
  return `${method} ${maskUrl(url)}${conditional}${body?.length ? ` body:${createHash("sha256").update(body).digest("hex").slice(0, 16)}` : ""}`;
}

// Wraps the kernel's request with a tape: recording, the real request runs, its caller gets the whole answer and the tape
// keeps it without the cookies the vendor set; replaying, no request leaves and an unrecorded one fails, naming it. A
// streamed request (SSE) is never taped: push sources replay their envelopes.
export function withTape<O extends RequestOpts>(request: (url: URL, o: O) => Promise<Answered>, tape: Tape): (url: URL, o: O) => Promise<Answered> {
  return async (url, o) => {
    if (o.onData) throw new Error("a streamed request is not taped: push sources replay their envelopes");
    const req: Json = { method: o.method, url: maskUrl(url.href), headers: kept(o.headers), ...(o.body ? { body: text(o.body, "request body") } : {}) };
    const res = Answer.parse(
      await tape.call(
        requestKey(o.method, url.href, o.headers, o.body),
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
