// The receiver's HTTP surface: POST /v1/batch and GET /healthz. A batch's envelope must be exact; each event is then judged on
// its own (core/src/kinds/telemetry.ts parseEvent), so a client a release ahead loses only the kinds this receiver doesn't know.
// The sender's IP is used only in memory, for the hourly limit; nothing logs it.
import { createHash } from "node:crypto";
import { BatchEnvelope, MAX_BYTES, parseEvent, type TelemetryEvent } from "../../core/src/kinds/telemetry.ts";

export type Table = "events" | "receipts" | "contacts";
type IngestDeps = {
  insert(table: Table, rows: Record<string, unknown>[]): Promise<void>;
  healthy(): Promise<boolean>;
  now(): number;
  blocked: ReadonlySet<string>;
  limits?: { perInstall: number; perIp: number; keys: number };
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// An event's own time must sit in this window: it picks the event's monthly partition, and a client clock far off would
// otherwise spread one insert over many partitions.
const PAST_MS = 30 * DAY;
const FUTURE_MS = DAY;

const json = (status: number, body: unknown) => Response.json(body, { status });

/** Fixed hourly windows per key; past `keys` distinct keys in one hour, a new key is refused, so the map stays bounded. */
function hourly(limit: number, keys: number, now: () => number) {
  let window = -1;
  const counts = new Map<string, number>();
  return (key: string): boolean => {
    const w = Math.floor(now() / HOUR);
    if (w !== window) {
      window = w;
      counts.clear();
    }
    const n = counts.get(key);
    if (n === undefined && counts.size >= keys) return false;
    if ((n ?? 0) >= limit) return false;
    counts.set(key, (n ?? 0) + 1);
    return true;
  };
}

/** A retried batch maps to the same receipt: the ids its events were sent with, whatever this receiver accepts of them. */
const batchKey = (events: unknown[]) =>
  createHash("sha256").update(events.map((e) => (typeof e === "object" && e !== null && "id" in e && typeof e.id === "string" ? e.id : "-")).join(",")).digest("hex").slice(0, 32);

const ts = (ms: number) => new Date(ms).toISOString();

export function createIngest(d: IngestDeps): { fetch(req: Request): Promise<Response> } {
  const l = d.limits ?? { perInstall: 120, perIp: 600, keys: 100_000 };
  const byInstall = hourly(l.perInstall, l.keys, d.now);
  const byIp = hourly(l.perIp, l.keys, d.now);
  // /healthz is public: its ClickHouse probe runs at most once per 10 s, however often it is asked.
  let health: { at: number; ok: Promise<boolean> } | undefined;
  const healthy = () => {
    if (!health || d.now() - health.at >= 10_000) health = { at: d.now(), ok: d.healthy().catch(() => false) };
    return health.ok;
  };

  async function batch(req: Request): Promise<Response> {
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return json(413, { error: "too_large" });
    // Cloudflare sets this header; the origin accepts only Cloudflare's authenticated pulls, so it can't be forged.
    if (!byIp(req.headers.get("cf-connecting-ip") ?? "unknown")) return json(429, { error: "rate_limited" });
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > MAX_BYTES) return json(413, { error: "too_large" });
    const body = new TextDecoder().decode(bytes);
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      return json(400, { error: "json" });
    }
    const env = BatchEnvelope.safeParse(raw);
    if (!env.success) return json(400, { error: "schema" });
    const b = env.data;
    if (d.blocked.has(b.install_id)) return new Response(null, { status: 204 });
    if (!byInstall(b.install_id)) return json(429, { error: "rate_limited" });

    const now = d.now();
    const rejected = { kind: 0, producer: 0, shape: 0, time: 0 };
    const events: TelemetryEvent[] = [];
    for (const e of b.events) {
      const v = parseEvent(b.producer, e);
      if (!v.ok) rejected[v.why]++;
      else if (Date.parse(v.event.at) < now - PAST_MS || Date.parse(v.event.at) > now + FUTURE_MS) rejected.time++;
      else events.push(v.event);
    }
    const received_at = ts(now);
    const release = b.release ?? "";
    try {
      // Events first: a failure after them answers 503, the client resends, and the ids and the batch key dedupe.
      if (events.length) {
        await d.insert("events", events.map(({ id, kind, at, release: r, ...data }) => ({ install_id: b.install_id, id, kind, at, received_at, producer: b.producer, release: r ?? release, data: JSON.stringify(data) })));
      }
      const n = rejected.kind + rejected.producer + rejected.shape + rejected.time;
      await d.insert("receipts", [{ install_id: b.install_id, batch_key: batchKey(b.events), received_at, sent_at: b.sent_at, producer: b.producer, release, ...b.env, exposure: b.env.exposure ?? "", accepted: events.length, rejected: n, rejected_kind: rejected.kind, rejected_producer: rejected.producer, rejected_shape: rejected.shape, rejected_time: rejected.time }]);
      if (b.contact_email) await d.insert("contacts", [{ install_id: b.install_id, email: b.contact_email, seen_at: received_at }]);
      return json(200, { accepted: events.length, rejected: n });
    } catch (err) {
      console.error(`ingest: storing a batch failed: ${err instanceof Error ? err.message : "unknown error"}`);
      return json(503, { error: "unavailable" });
    }
  }

  return {
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/v1/batch") return req.method === "POST" ? batch(req) : json(405, { error: "method" });
      if (pathname === "/healthz" && req.method === "GET") return (await healthy()) ? json(200, { ok: true }) : json(503, { ok: false });
      return json(404, { error: "not_found" });
    },
  };
}
