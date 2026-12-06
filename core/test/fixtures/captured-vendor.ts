import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";

// The phase 0 capture as vendor input (phase 4 Task 7, "Fixtures and the gate" half 1): every captured `source_event`
// and every uncapped `source_row` table become vendor items, served through the real runner, and the capture is the
// oracle. A capture directory holds `<day>.ndjson.gz` files of `{ flow, source_key, at, input, expected }` lines
// (docs/product-history/baselines/capture.md). The real one is private; CI generates a synthetic one in that format.

export type CapturedEvent = { key: string; connection: string; id: string; kind: string; resource?: string; author?: string; bot: boolean; at: number };
export type CapturedRow = { key: string; rel: string; at: number; row: Record<string, unknown> };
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
// Release values legacy wrote only while migrating; none appears in the capture today. A key named here is skipped.
export const EXCLUDED_RELEASES = new Set<string>([]);
const CAP = 5000;

// The legacy warehouse views (each also captured under its view name, beside its table): a view is never an input.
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
const RowExpected = z.object({ row: z.record(z.string(), z.unknown()) });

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
