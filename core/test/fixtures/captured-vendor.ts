import type { FetchFrom, FetchResult, Json } from "@aidenhq/core-sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import type { SourceCalls } from "../../src/sources/index.ts";
import { world } from "../fixture.ts";
import { memVault } from "./source-world.ts";
import { until } from "../until.ts";
import { fakeVendor, type FakeVendor, type VItem } from "./fake-source.ts";

// The phase 0 capture as vendor input (phase 4 Task 7, "Fixtures and the gate" half 1): every captured `source_event`
// and every uncapped `source_row` table become vendor items, served through the real runner, and the capture is the
// oracle. A capture directory holds `<day>.ndjson.gz` files of `{ flow, source_key, at, input, expected }` lines
// (docs/product-history/baselines/capture.md). The real one is private; CI generates a synthetic one in that format.

export type CapturedEvent = { key: string; connection: string; id: string; kind: string; resource?: string; author?: string; bot: boolean; at: number };
export type CapturedRow = { key: string; rel: string; at: number; row: Record<string, Json> };
export type Capture = {
  events: CapturedEvent[];
  rows: CapturedRow[];
  // Hand-backs (release `reoffer`), checked by the routing tests, not by the runner's oracle.
  reoffers: string[];
  // Tables with a day at the capture's 5,000-row cap: they cannot prove "no gaps", so they are left out, by name.
  capped: string[];
  // A key captured on two days (the same item counted once).
  repeated: string[];
};

// Not sources: internal emitters append through the host's events API.
export const INTERNAL = new Set(["intake", "apps", "security", "tasks", "fleet-steward", "fleet_steward"]);
// Release values written only while migrating; none appears in the capture today. A key named here is skipped.
export const EXCLUDED_RELEASES = new Set<string>([]);
const CAP = 5000;

// The warehouse views (each also captured under its view name, beside its table): a view is never an input.
const VIEWS = new Set(
  [
    "src_docs.changes", "src_docs.docs",
    "src_github.changes", "src_github.checks", "src_github.commits", "src_github.deployments", "src_github.issues", "src_github.pr_comments", "src_github.pr_files",
    "src_github.pr_reviews", "src_github.pr_stats", "src_github.pr_threads", "src_github.pr_timeline", "src_github.project_items", "src_github.projects",
    "src_github.releases", "src_github.velocity_coverage", "src_github.workflow_jobs", "src_github.workflow_runs",
    "src_hubspot.activities", "src_hubspot.changes", "src_hubspot.companies", "src_hubspot.contacts", "src_hubspot.deal_stages", "src_hubspot.deals", "src_hubspot.deals_won",
    "src_jira.board_sprints", "src_jira.boards", "src_jira.changes", "src_jira.confluence_pages", "src_jira.issue_changelog", "src_jira.issues", "src_jira.sprints",
    "src_linear.changes", "src_linear.comments", "src_linear.cycles", "src_linear.issues", "src_linear.projects",
    "src_meetings.changes", "src_meetings.meetings", "src_meetings.notes", "src_meta.people_identities",
    "src_notion.changes", "src_notion.comments", "src_notion.pages",
    "src_security.changes", "src_security.findings", "src_security.zerowire", "src_servers.fleet", "src_servers.servers",
    "src_slack.changes", "src_slack.messages", "src_slack.threads",
    "src_telegram.changes", "src_telegram.chats", "src_telegram.messages", "src_whatsapp.changes", "src_whatsapp.chats", "src_whatsapp.messages",
  ],
);

const Line = z.object({ flow: z.string(), source_key: z.string(), at: z.number(), input: z.unknown(), expected: z.unknown() });
const EventInput = z.object({ connection: z.string(), id: z.string(), kind: z.string(), resource: z.string().nullish(), author: z.unknown(), bot: z.union([z.number(), z.boolean()]).nullish() });
const RowInput = z.object({ table: z.string() });
const JsonValue: z.ZodType<Json> = z.lazy(() => z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(JsonValue), z.record(z.string(), JsonValue)]));
const RowExpected = z.object({ row: z.record(z.string(), JsonValue) });

// Reads the named days. Unknown release values fail the read, naming the key, unless excluded by name.
export function readCapture(dir: string, days: string[]): Capture {
  const events = new Map<string, CapturedEvent>();
  const rows = new Map<string, CapturedRow>();
  const reoffers: string[] = [];
  const repeated: string[] = [];
  const perDay = new Map<string, number>();
  for (const day of days) {
    const text = gunzipSync(readFileSync(join(dir, `${day}.ndjson.gz`))).toString("utf8");
    for (const l of text.split("\n")) {
      if (!l.includes('"source_')) continue;
      const o = Line.parse(JSON.parse(l));
      if (o.flow === "source_event") {
        const i = EventInput.parse(o.input);
        if (INTERNAL.has(i.connection)) continue;
        const release = o.source_key.slice(o.source_key.lastIndexOf(":") + 1);
        const key = o.source_key.slice(0, o.source_key.lastIndexOf(":"));
        if (release === "reoffer") {
          reoffers.push(key);
          continue;
        }
        if (release !== "") {
          if (EXCLUDED_RELEASES.has(o.source_key)) continue;
          throw new Error(`captured event ${o.source_key} has release ${release}, which the oracle does not know`);
        }
        if (events.has(key)) repeated.push(key);
        const author = typeof i.author === "string" ? i.author : undefined;
        events.set(key, { key, connection: i.connection, id: i.id, kind: i.kind, ...(i.resource ? { resource: i.resource } : {}), ...(author ? { author } : {}), bot: Boolean(i.bot), at: o.at });
      } else if (o.flow === "source_row") {
        const rel = RowInput.parse(o.input).table;
        perDay.set(`${rel}|${day}`, (perDay.get(`${rel}|${day}`) ?? 0) + 1);
        if (VIEWS.has(rel)) continue;
        if (rows.has(o.source_key)) repeated.push(o.source_key);
        rows.set(o.source_key, { key: o.source_key, rel, at: o.at, row: RowExpected.parse(o.expected).row });
      }
    }
  }
  const capped = [...new Set([...perDay].filter(([, n]) => n >= CAP).map(([k]) => k.split("|")[0] ?? ""))].filter((r) => !VIEWS.has(r)).sort();
  return {
    events: [...events.values()].sort((a, b) => a.at - b.at),
    rows: [...rows.values()].filter((r) => !capped.includes(r.rel)).sort((a, b) => a.at - b.at),
    reoffers,
    capped,
    repeated,
  };
}

// A synthetic capture in the private one's format: two days of events on two connections (with timestamp ties), rows of
// one ordinary table (and its view), one table at the cap, and an internal emitter's events, which the oracle skips.
export function syntheticCapture(dir: string, start = Date.parse("2026-12-03T00:00:00Z")): string[] {
  mkdirSync(dir, { recursive: true });
  const DAY = 86_400_000;
  const days: string[] = [];
  for (let d = 0; d < 2; d++) {
    const day = new Date(start + d * DAY).toISOString().slice(0, 10);
    days.push(day);
    const lines: unknown[] = [];
    for (let i = 0; i < 120; i++) {
      // Every third pair shares a millisecond, so ties fall across page boundaries.
      const at = start + d * DAY + Math.floor(i / 2) * 600_000 + (i % 2 === 0 || i % 6 === 1 ? 0 : 1);
      const connection = i % 3 === 0 ? "github" : "slack";
      const id = `${connection}-${d}-${i}`;
      lines.push({ flow: "source_event", source_key: `${connection}:${id}:`, at, input: { seq: i, connection, resource: `r${i % 4}`, id, object: "o", kind: "message", author: `u${i % 5}`, bot: 0, held: 0, body: {} }, expected: {} });
    }
    lines.push({ flow: "source_event", source_key: `intake:jb:${d}:`, at: start + d * DAY, input: { seq: 0, connection: "intake", resource: "x", id: `jb:${d}`, object: "o", kind: "judgment", author: null, bot: 0, held: 0, body: {} }, expected: {} });
    for (let i = 0; i < 40; i++) {
      const at = start + d * DAY + i * 1_800_000;
      lines.push({ flow: "source_row", source_key: `src_slack.message:${d}-${i}`, at, input: { table: "src_slack.message", time_column: "updated_at" }, expected: { row: { id: `${d}-${i}`, updated_at: new Date(at).toISOString(), n: i } } });
      lines.push({ flow: "source_row", source_key: `src_slack.messages:${d}-${i}`, at, input: { table: "src_slack.messages", time_column: "updated_at" }, expected: { row: { id: `${d}-${i}` } } });
    }
    for (let i = 0; i < CAP; i++) lines.push({ flow: "source_row", source_key: `src_github.wf_job:${d}-${i}`, at: start + d * DAY, input: { table: "src_github.wf_job", time_column: "at" }, expected: { row: { id: i } } });
    writeFileSync(join(dir, `${day}.ndjson.gz`), gzipSync(lines.map((x) => `${JSON.stringify(x)}\n`).join("")));
  }
  return days;
}

// ---- the replay: the capture through the real runner, with faults, against the capture as the oracle -------------------

export type Faults = {
  // Items listed after the walk passed their time: inside the overlap window for a time cursor (the overlap re-reads
  // them), anywhere for a token cursor (listed by change number). An item a time cursor's vendor lists later than its
  // overlap is beyond what any time cursor can see, so that case is the token cursor's only.
  late?: boolean;
  // A refused cursor on random continuation pages of the live walk (S4 repair after part of the walk committed).
  deadCursor?: boolean;
  // A call that dies mid-page (S5 backoff; the next pass re-reads).
  deadline?: boolean;
  // Items also delivered through the webhook entry, each twice (a vendor's retried delivery), while polling lists them.
  dupPush?: boolean;
};
export type ReplayReport = {
  liveSince: string;
  expected: { events: number; rows: number };
  events: { missing: string[]; extra: string[]; twice: string[] };
  rows: { missing: string[]; extra: string[]; baselineWrong: string[]; dataWrong: string[] };
  // Announced events whose `day0` mark disagrees with the oracle (set exactly on Day 0 items, those before `live_since`).
  day0Wrong: string[];
  injected: { deadCursor: number; deadline: number; late: number; pushed: number };
  // Each source's scope at the end and its dispositions: what to read when the report is not clean.
  scopes: { source: string; state: string; error: string | null; dispositions: string[] }[];
};

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const OVERLAP_MS = 2 * 3_600_000;
const ROWS = "cap_rows";
const sourceName = (connection: string) => `cap_${connection.replace(/[^a-z0-9_]/g, "_")}`;
const iso = (ms: number) => new Date(ms).toISOString();

// A small seeded generator, so a failing replay runs again exactly.
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4_294_967_296;
  };
}

type Feed = { vendor: FakeVendor; cursor: "time" | "token"; items: VItem[] };

// One run. Each captured connection is a source of event-only items (time and token cursors alternate); the rows are
// one more source with one generic table. Run with `mid`, `live_since` sits mid-capture and the history window reaches
// the capture's start, so the half before it is the first connect's Day 0: read back and announced once, marked `day0`.
// Returns what differs from the capture: an empty report is a pass.
export async function replayCapture(cap: Capture, o: { faults: Faults; mid?: boolean; seed?: number; pageSize?: number }): Promise<ReplayReport> {
  const random = rng(o.seed ?? 7);
  const first = Math.min(cap.events[0]?.at ?? Infinity, cap.rows[0]?.at ?? Infinity);
  const last = Math.max(cap.events.at(-1)?.at ?? 0, cap.rows.at(-1)?.at ?? 0);
  if (!Number.isFinite(first)) throw new Error("the capture holds nothing to replay");
  const liveSince = o.mid ? Math.floor((first + last) / 2) : first - MIN_MS;
  const historyDays = o.mid ? Math.ceil((liveSince - first) / DAY_MS) + 1 : 0;
  const clock = { offsetMs: liveSince - Date.now() };
  const now = () => new Date(Date.now() + clock.offsetMs);

  const connections = [...new Set(cap.events.map((e) => e.connection))].sort();
  const feeds = new Map<string, Feed>();
  const loaded = [...connections, ROWS].map((c, i) => {
    const cursor: "time" | "token" = c === ROWS || i % 2 === 1 ? "token" : "time";
    const vendor = fakeVendor({ cursor, overlapMs: OVERLAP_MS, pageSize: o.pageSize ?? 250, now, existsNow: true });
    vendor.scopes = [{ scope: "all", retire: "keep" }];
    const name = c === ROWS ? ROWS : sourceName(c);
    const items: VItem[] =
      c === ROWS
        ? cap.rows.map((r) => ({ id: r.key, at: r.at, scope: "all", seq: 0, item: { at: iso(r.at), table: "row", row: { rel: r.rel, key: r.key, at: iso(r.at), data: r.row } } }))
        : cap.events
            .filter((e) => e.connection === c)
            .map((e) => ({
              id: e.id,
              at: e.at,
              scope: "all",
              seq: 0,
              item: { at: iso(e.at), events: [{ id: e.id, kind: e.kind, bot: e.bot, ...(e.resource ? { resource: e.resource } : {}), ...(e.author ? { author: e.author } : {}) }] },
            }));
    feeds.set(name, { vendor, cursor, items });
    const tables = c === ROWS ? [{ name: "row", key: ["rel", "key"], cols: { rel: "text", key: "text", at: "timestamptz", data: "jsonb" } }] : [];
    return { module: "cap", connection: c, decl: { name, tables, cursor, overlapMs: OVERLAP_MS, historyDays, everyMs: MIN_MS } };
  });
  const feed = (name: string) => {
    const f = feeds.get(name);
    if (!f) throw new Error(`no captured feed for source ${name}`);
    return f;
  };
  const calls: SourceCalls = {
    scopes: (src, ...a) => feed(src.decl.name).vendor.calls.scopes(src, ...a),
    start: (src, ...a) => feed(src.decl.name).vendor.calls.start(src, ...a),
    fetch: (src, ...a) => feed(src.decl.name).vendor.calls.fetch(src, ...a),
    summonCheck: (src, ...a) => feed(src.decl.name).vendor.calls.summonCheck(src, ...a),
    // A pushed delivery names one captured item by id; the webhook maps it exactly as the vendor lists it.
    webhook: async (src, envelope) => {
      const id = z.object({ id: z.string() }).parse(envelope.payload).id;
      const hit = feed(src.decl.name).items.find((i) => i.id === id);
      if (!hit?.item) throw new Error(`no captured item ${id}`);
      return { account: "acct", scope: "all", items: [hit.item] };
    },
    listen: (src, ...a) => feed(src.decl.name).vendor.calls.listen(src, ...a),
  };

  const w = await world({ sources: { loaded, calls, vault: memVault() }, sourceNeeds: { bulkIngest: async () => true, enabled: async () => ({ features: [], appSources: [] }) } });
  try {
    w.clock.offsetMs = clock.offsetMs;
    const api = w.core.sources;
    if (!api) throw new Error("the sources runner is not wired");
    await w.db.owner.tx(async (tx) => {
      await tx.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'cap', 'official', 'd', 'loaded')", [w.ws]);
      for (const l of loaded) await tx.query("insert into core.connections (workspace_id, name, module, transport, status) values ($1, $2, 'cap', '{}', 'connected')", [w.ws, l.connection]);
    });
    const add = (f: Feed, list: VItem[]) => {
      for (const i of list) f.vendor.items.push({ ...i, seq: ++f.vendor.seq });
    };
    // What exists before the account connects is the past (history); the rest arrives after the live cursor is taken.
    for (const f of feeds.values()) add(f, f.items.filter((i) => i.at < liveSince));
    for (const l of loaded) {
      const r = await api.connect(w.ws, l.decl.name, "acct");
      if (r) throw new Error(`connect ${l.decl.name}: ${r.why}`);
    }
    await until("every scope took its live cursor", async () => Number((await w.q("select count(*) as n from core.source_scopes where state = 'starting' or live is null"))[0]?.n) === 0, 60_000);
    // Each scope's real `live_since` (its clock ran on while the database started): the oracle splits news there.
    const cutoff = new Map((await w.q("select source, live_since from core.source_scopes")).map((r) => [String(r.source), z.date().parse(r.live_since).getTime()]));
    const cutoffOf = (source: string) => {
      const c = cutoff.get(source);
      if (c === undefined) throw new Error(`source ${source} has no scope`);
      return c;
    };
    const activation = new Map((await w.q("select source, live_since from core.source_accounts")).map((r) => [String(r.source), z.date().parse(r.live_since).getTime()]));
    const activationOf = (source: string) => {
      const a = activation.get(source);
      if (a === undefined) throw new Error(`source ${source} has no account`);
      return a;
    };

    // Late items are held back and listed only after the first walk; the faults sit at random fetches.
    const injected = { deadCursor: 0, deadline: 0, late: 0, pushed: 0 };
    const held = new Map<string, VItem[]>();
    for (const [name, f] of feeds) {
      const future = f.items.filter((i) => i.at >= liveSince);
      const lastAt = future.at(-1)?.at ?? 0;
      const late = o.faults.late ? future.filter((i) => random() < 0.03 && (f.cursor === "token" || i.at >= lastAt - OVERLAP_MS / 2)) : [];
      held.set(name, late);
      injected.late += late.length;
      add(f, future.filter((i) => !late.includes(i)));
      if (o.faults.dupPush && name !== ROWS) {
        // At or after the scope's own cutoff: between the account's connect and the scope's `live_since` a push is news the
        // poll never lists, which the oracle does not model.
        for (const i of future.filter((x) => x.at >= cutoffOf(name) && random() < 0.05)) {
          for (let n = 0; n < 2; n++) {
            const r = await api.push(w.ws, { source: name }, { type: "event", payload: { id: i.id } }, { via: "webhook" });
            if (!("committed" in r)) throw new Error(`push of ${i.id} was refused: ${r.why}`);
          }
          injected.pushed++;
        }
      }
      const pages = Math.ceil(f.vendor.items.length / (o.pageSize ?? 250)) + 4;
      for (let k = 0; k < pages * 2; k++) {
        const r = random();
        // Counted when the vendor answers with the fault, not when it is queued.
        if (o.faults.deadCursor && r < 0.08) {
          // Only on a continuation page of a live walk (a refusal after part of the walk committed): until one comes, it
          // moves one place back each fetch, so the faults behind it still fire.
          const refuse = (from: FetchFrom, mode: "live" | "history"): FetchResult | undefined => {
            if (mode !== "live" || !("page" in from) || from.page === undefined) {
              f.vendor.script.splice(1, 0, refuse);
              return undefined;
            }
            injected.deadCursor++;
            return { cursorInvalid: true };
          };
          f.vendor.script.push(refuse);
        } else if (o.faults.deadline && r > 0.92) {
          f.vendor.script.push(() => {
            injected.deadline++;
            return "throw";
          });
        } else {
          f.vendor.script.push(() => undefined);
          continue;
        }
        // A second refusal before the repair commits a page is S6 (the owner's resync), not a gap: faults stay apart.
        for (let n = 0; n < 3; n++) f.vendor.script.push(() => undefined);
      }
    }

    // Passes run until nothing more lands: each round moves the clock past the next pass (and a short backoff) and waits
    // for every pass it made due. A round is short, so a pass's 10-minute budget is not spent by the clock jumping.
    // The oracle's sets: every captured event from its scope's Day 0 window (account activation less the history days)
    // exactly once, nothing else; every row once, baseline exactly when it is older than the account's activation, with the
    // captured data.
    const windowOf = (source: string) => activationOf(source) - historyDays * DAY_MS;
    const want = new Set(cap.events.filter((e) => e.at >= windowOf(sourceName(e.connection))).map((e) => e.key));
    const rowsWant = new Map(cap.rows.map((r) => [r.key, r]));
    const heldWant = [...held].reduce((n, [name, list]) => n + (name === ROWS ? list.length : list.filter((i) => i.at >= windowOf(name)).length), 0);

    // Passes run until everything wanted has landed (or, on a failing replay, nothing more lands for a while): each round
    // moves the clock past the next pass and any short backoff, and waits for every pass it made due. A round is short,
    // so a pass's 10-minute budget is not spent by the clock jumping.
    const landed = async () => Number((await w.q(`select (select count(*) from events.log where source = any($1)) + (select count(*) from src_${ROWS}.row) as n`, [connections]))[0]?.n);
    const settle = async (target: number) => {
      let quiet = 0;
      let seen = -1;
      while (quiet < 6) {
        w.clock.offsetMs += 2 * MIN_MS;
        const at = new Date(Date.now() + w.clock.offsetMs);
        await until(
          "every due pass ran",
          async () => Number((await w.q("select count(*) as n from core.source_scopes where state in ('starting', 'history', 'live') and (live_run is not null or next_at <= $1)", [at]))[0]?.n) === 0,
          600_000,
        );
        const n = await landed();
        if (n >= target) return;
        quiet = n === seen ? quiet + 1 : 0;
        seen = n;
      }
    };
    const target = want.size + rowsWant.size;
    await settle(target - heldWant);
    for (const [name, list] of held) add(feed(name), list);
    await settle(target);

    const got = new Map<string, number>();
    const day0 = new Map<string, boolean>();
    for (const r of await w.q("select source, body->>'id' as id, count(*) as n, bool_or(body ? 'day0') as day0 from events.log where source = any($1) group by 1, 2", [connections])) {
      got.set(`${String(r.source)}:${String(r.id)}`, Number(r.n));
      day0.set(`${String(r.source)}:${String(r.id)}`, r.day0 === true);
    }
    const beforeLive = new Map(cap.events.map((e) => [e.key, e.at < activationOf(sourceName(e.connection))]));
    const rowsGot = new Map<string, { baseline: boolean; data: unknown }>();
    for (const r of await w.q(`select key, baseline, data from src_${ROWS}.row`)) rowsGot.set(String(r.key), { baseline: r.baseline === true, data: r.data });
    const scopes = (await w.q("select s.source, s.state, s.last_error, coalesce(array_agg(d.outcome || ': ' || d.why) filter (where d.outcome is not null), '{}') as d from core.source_scopes s left join core.dispositions d on d.subject = s.source || '/' || s.account || '/' || s.scope group by 1, 2, 3 order by 1")).map((r) => ({
      source: String(r.source),
      state: String(r.state),
      error: r.last_error == null ? null : String(r.last_error),
      dispositions: z.array(z.string()).parse(r.d),
    }));
    return {
      liveSince: iso(cutoffOf(ROWS)),
      expected: { events: want.size, rows: rowsWant.size },
      events: {
        missing: [...want].filter((k) => !got.has(k)).sort(),
        extra: [...got.keys()].filter((k) => !want.has(k)).sort(),
        twice: [...got].filter(([, n]) => n > 1).map(([k]) => k).sort(),
      },
      rows: {
        missing: [...rowsWant.keys()].filter((k) => !rowsGot.has(k)).sort(),
        extra: [...rowsGot.keys()].filter((k) => !rowsWant.has(k)).sort(),
        baselineWrong: [...rowsWant].filter(([k, r]) => rowsGot.has(k) && rowsGot.get(k)?.baseline !== r.at < activationOf(ROWS)).map(([k]) => k).sort(),
        dataWrong: [...rowsWant].filter(([k, r]) => rowsGot.has(k) && !isDeepStrictEqual(rowsGot.get(k)?.data, r.row)).map(([k]) => k).sort(),
      },
      day0Wrong: [...day0].filter(([k, d]) => beforeLive.has(k) && beforeLive.get(k) !== d).map(([k]) => k).sort(),
      injected,
      scopes,
    };
  } finally {
    await w.close();
  }
}

// A report with nothing missing, extra, doubled or misclassified.
export const clean = (r: ReplayReport) =>
  [r.events.missing, r.events.extra, r.events.twice, r.rows.missing, r.rows.extra, r.rows.baselineWrong, r.rows.dataWrong, r.day0Wrong].every((l) => l.length === 0);
