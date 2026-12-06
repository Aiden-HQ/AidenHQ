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
  // Records `live()`'s answer under `key`, or (replaying) answers with the next one recorded under it.
  call(key: string, req: Json, live: () => Promise<Json>): Promise<Json>;
  // Keys recorded but never asked for (replaying): a mapper that skips a request legacy made shows here.
  unused(): string[];
  // Writes a recording; a replay has nothing to write.
  close(): void;
};

const Line = z.object({ key: z.string(), req: z.unknown(), res: z.unknown() });

// Every string leaf masked, keys too; numbers, booleans and structure kept.
export function scrub(v: Json): Json {
  if (typeof v === "string") return maskSecrets(v);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(scrub);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [maskSecrets(k), scrub(x)]));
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
      async call(key, req, live) {
        const res = await live();
        lines.push(JSON.stringify({ key: maskSecrets(key), req: scrub(req), res: scrub(res) }));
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
      const k = maskSecrets(key);
      const next = queue.get(k)?.shift();
      if (next === undefined) throw new Error(`the tape has no recorded answer for ${k}`);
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

// The request headers a tape keeps: content negotiation, caching and versions. Credentials are never kept.
const KEPT = new Set(["accept", "content-type", "if-none-match", "if-modified-since", "range"]);
const kept = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => KEPT.has(k.toLowerCase()) || /-version$/i.test(k)).map(([k, v]) => [k.toLowerCase(), v]));
const text = (b: Buffer): { body: string } | { body_base64: string } => {
  const s = b.toString("utf8");
  return Buffer.from(s, "utf8").equals(b) ? { body: s } : { body_base64: b.toString("base64") };
};
const Answer = z.object({ status: z.number(), headers: z.record(z.string(), z.string()), body: z.string().optional(), body_base64: z.string().optional() });

// One request's key: method, URL and (when it has one) a digest of its body.
export const requestKey = (method: string, url: string, body?: Buffer) => `${method} ${url}${body?.length ? ` body:${createHash("sha256").update(body).digest("hex").slice(0, 16)}` : ""}`;

// Wraps the kernel's request with a tape: recording, the real request runs and its answer is kept; replaying, no request
// leaves and an unrecorded one fails, naming it. A streamed request (SSE) is never taped: push sources replay envelopes.
export function withTape<O extends RequestOpts>(request: (url: URL, o: O) => Promise<Answered>, tape: Tape): (url: URL, o: O) => Promise<Answered> {
  return async (url, o) => {
    if (o.onData) throw new Error("a streamed request is not taped: push sources replay their envelopes");
    const req: Json = { method: o.method, url: url.href, headers: kept(o.headers), ...(o.body ? text(o.body) : {}) };
    const res = Answer.parse(
      await tape.call(requestKey(o.method, url.href, o.body), req, async () => {
        const r = await request(url, o);
        // A cookie the vendor sets is a credential: it is never kept.
        const headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => k.toLowerCase() !== "set-cookie"));
        return { status: r.status, headers, ...text(r.body) };
      }),
    );
    return { status: res.status, headers: res.headers, body: res.body_base64 !== undefined ? Buffer.from(res.body_base64, "base64") : Buffer.from(res.body ?? "", "utf8") };
  };
}
