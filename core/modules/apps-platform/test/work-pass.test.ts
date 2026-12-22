import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { DUE } from "../src/util.ts";
import worker from "../src/worker.ts";

const BASE = Date.parse("2026-12-21T23:00:00Z");
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const Effect = z.object({ position: z.string(), kind: z.string(), event: z.string().optional(), connection: z.string().optional(), tool: z.string().optional(), args: z.record(z.string(), z.unknown()).optional(), body: z.unknown().optional(), of: z.array(z.string()).optional() }).loose();
type SeenEffect = z.infer<typeof Effect>;
type Result = { rows: Record<string, unknown>[]; rowCount: number };
const empty = (): Result => ({ rows: [], rowCount: 0 });
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map((x: unknown) => String(x)) : []);
const texts = (v: unknown): (string | null)[] => (Array.isArray(v) ? v.map((x: unknown) => (x === null ? null : String(x))) : []);
const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.map((x: unknown) => Number(x)) : []);

type AutoRow = { app: string; sha: string | null; token: string; tries: number; filings: number; recent: boolean };
type NoteRow = { name: string; app: string; pr: number; repo: string; said: string | null; comment: number | null };
type LivePreview = { name: string; app: string; pr: number; sha: string; state: string; url?: string };
type Cursor = { after: string };
type Scan = { phase: string; source: string; after_user: string; linked_source: string; linked_user: string; after_email: string };
type StagedUser = { source: string; user_id: string; email: string; display_name: string | null };
type Proposal = { email: string; display_name: string | null; person_id: number | null; members: { source: string; user_id: string; display_name: string | null }[] };
type BuildRow = { key: string; task: string; app: string; stage: string };
type TaskRow = { task: string; number: number; status: string };
type World = {
  auto: AutoRow[];
  notes: NoteRow[];
  receipts: Map<string, { effects: unknown[]; more: boolean }>;
  live: LivePreview[];
  healthEffects: Map<string, { effects: unknown[]; more: boolean }>;
  cursor?: Cursor | undefined;
  scan?: Scan | undefined;
  sources: { ordinal: number; source: string }[];
  stagedUsers: StagedUser[];
  stagedLinks: Map<string, number>;
  proposals: Map<string, Proposal>;
  links: Map<string, number>;
  hostCallsInTx: string[];
  fileCalls: { tool: string; args: Record<string, unknown>; key: string }[];
  previewPuts: number[];
  reconcileCursor: string | null;
  previewCursor: { after: string; retry: string } | null;
  buildCursor: string | null;
  builds: BuildRow[];
  buildChanges: { id: number; build_key: string; app: string }[];
  nextBuildChangeId: number;
  pendingSweep: boolean;
  warehouseCalls: { sql: string; params: unknown[] }[];
  incidentReads: string[];
};

type Opts = {
  autoApps?: { app: string; repo: string; branch: string; auto: boolean; first: boolean }[];
  auto?: AutoRow[];
  previewApps?: { app: string; repo: string; branch: string; host: string }[];
  notes?: NoteRow[];
  live?: LivePreview[];
  prs?: Record<string, { number: number; head: string }[]>;
  known?: string[];
  healthLooks?: { name: string; grace_sec: number; liveness: boolean; held?: boolean }[];
  userSources?: { source: string; users: { user_id: string; email: string; display_name?: string; handle?: string; is_bot?: boolean }[] }[];
  links?: { source: string; source_user_id: string; person_id: number }[];
  failSources?: string[];
  transientSources?: string[];
  columnErrorSources?: string[];
  builds?: BuildRow[];
  tasks?: TaskRow[];
  onPreviewPut?: (a: { app: string; pr: number; sha: string }) => void | Promise<unknown>;
  onFile?: (f: { tool: string; args: Record<string, unknown>; key: string }) => void;
  onCursor?: (after: string) => void;
  onScan?: (scan: Scan) => void;
  onTasksFind?: (a: { task?: string | undefined; number?: number | undefined }) => unknown;
};

function world(o: Opts = {}): World {
  return {
    auto: o.auto ?? [],
    notes: o.notes ?? [],
    receipts: new Map(),
    live: o.live ?? [],
    healthEffects: new Map(),
    sources: [],
    stagedUsers: [],
    stagedLinks: new Map(),
    proposals: new Map(),
    links: new Map((o.links ?? []).map((l) => [`${l.source}/${l.source_user_id}`, l.person_id])),
    hostCallsInTx: [],
    fileCalls: [],
    previewPuts: [],
    reconcileCursor: null,
    previewCursor: null,
    buildCursor: null,
    builds: o.builds ?? [],
    buildChanges: [],
    nextBuildChangeId: 1,
    pendingSweep: false,
    warehouseCalls: [],
    incidentReads: [],
  };
}

function makeCtx(w: World, o: Opts, deadline: () => number): { ctx: HostApi } {
  let depth = 0;
  const query = async (sql: string, params: unknown[] = []): Promise<Result> => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("select pg_advisory_xact_lock")) return empty();
    if (s.startsWith("select position, effects, more from preview_deliveries where position = any")) {
      const rows = strings(params[0]).flatMap((position) => {
        const r = w.receipts.get(position);
        return r ? [{ position, effects: r.effects, more: r.more }] : [];
      });
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("select effects from preview_deliveries where position = $1")) {
      const r = w.receipts.get(String(params[0]));
      return r ? { rows: [{ effects: r.effects, more: r.more }], rowCount: 1 } : empty();
    }
    if (s.startsWith("insert into preview_deliveries (position, effects, more) values")) {
      w.receipts.set(String(params[0]), { effects: z.array(z.unknown()).parse(JSON.parse(String(params[1]))), more: params[2] === true });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("insert into preview_deliveries (position, effects) values")) {
      w.receipts.set(String(params[0]), { effects: z.array(z.unknown()).parse(JSON.parse(String(params[1]))), more: false });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("delete from preview_deliveries")) return empty();
    if (s.startsWith("delete from preview_owed")) return empty();
    if (s.startsWith("select repo from prs_known")) return { rows: (o.known ?? []).map((repo) => ({ repo })), rowCount: o.known?.length ?? 0 };
    if (s.startsWith("select name, app, pr, repo, said, comment from previews")) return { rows: w.notes.map((n) => ({ ...n })), rowCount: w.notes.length };
    if (s.startsWith("select after, retry from preview_cursor where id")) return w.previewCursor === null ? empty() : { rows: [{ ...w.previewCursor }], rowCount: 1 };
    if (s.startsWith("insert into preview_cursor")) {
      w.previewCursor = { after: String(params[0]), retry: String(params[1] ?? "") };
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("delete from preview_cursor where id")) {
      w.previewCursor = null;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("select number, head from prs where repo = $1")) {
      const rows = o.prs?.[String(params[0])] ?? [];
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (s.startsWith("select a.app, a.repo, p.number, p.head")) {
      const [apps, repos] = [strings(params[0]), strings(params[1])];
      const limit = Number(params[3] ?? 3);
      const rows = apps.flatMap((app, i) => (o.prs?.[(repos[i] ?? "").toLowerCase()] ?? []).slice(0, limit).map((r) => ({ app, repo: repos[i] ?? "", number: r.number, head: r.head })));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("insert into previews (name, app, pr, repo) values")) {
      const [name, app, pr, repo] = [String(params[0]), String(params[1]), Number(params[2]), String(params[3])];
      const cur = w.notes.find((n) => n.name === name);
      if (cur) {
        cur.repo = repo;
        if (cur.said?.startsWith("gone:")) cur.said = null;
      } else w.notes.push({ name, app, pr, repo, said: null, comment: null });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("update previews set said = $2 where name = $1")) {
      const n = w.notes.find((x) => x.name === String(params[0]));
      if (n) n.said = params[1] === null ? null : String(params[1]);
      return { rows: [], rowCount: n ? 1 : 0 };
    }
    if (s.startsWith("update previews set said = $2, repo = $3 where name = $1")) {
      const n = w.notes.find((x) => x.name === String(params[0]));
      if (n) {
        n.said = String(params[1]);
        n.repo = String(params[2]);
      }
      return { rows: [], rowCount: n ? 1 : 0 };
    }
    if (s.startsWith("delete from previews where name = $1")) {
      const before = w.notes.length;
      w.notes = w.notes.filter((n) => n.name !== String(params[0]));
      return { rows: [], rowCount: before - w.notes.length };
    }
    if (s.startsWith("delete from pending_deploys") || s.startsWith("update pending_deploys") || s.startsWith("select app, req, sha, grace, tries from pending_deploys")) return empty();
    if (s.startsWith("select app, sha, req from pending_deploys")) return empty();
    if (s.startsWith("insert into pending_sweep")) {
      w.pendingSweep = true;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("select started_at from pending_sweep")) return w.pendingSweep ? { rows: [{ started_at: Date.now() }], rowCount: 1 } : empty();
    if (s.startsWith("delete from pending_sweep")) {
      w.pendingSweep = false;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("select key, body->>'task' as task, body->>'name' as name from builds")) {
      const after = String(params[0] ?? "");
      const rows = w.builds
        .filter((b) => b.stage !== "live" && b.task.trim() > after)
        .sort((a, b) => a.task.localeCompare(b.task) || a.key.localeCompare(b.key))
        .map((b) => ({ key: b.key, task: b.task, name: b.app }));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("delete from builds where key = any($1::text[]) and stage <> 'live'")) {
      const [keys, id, num] = [strings(params[0]), String(params[1]), String(params[2])];
      const removed: { key: string; name: string; body: unknown; stage: string; updated_at: number }[] = [];
      w.builds = w.builds.filter((b) => {
        const task = b.task.trim();
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(task);
        const digits = /([0-9]+)$/.exec(task)?.[1]?.replace(/^0+(?=\d)/, "");
        const matches = task.toLowerCase() === id.toLowerCase() || (!isUuid && digits === num);
        const hit = b.stage !== "live" && keys.includes(b.key) && matches;
        if (hit) removed.push({ key: b.key, name: b.app, body: { task: b.task, name: b.app }, stage: b.stage, updated_at: BASE });
        return !hit;
      });
      return { rows: removed, rowCount: removed.length };
    }
    if (s.startsWith("insert into builds (key, body, stage, updated_at) select")) {
      const [keys, bodies, stages] = [strings(params[0]), strings(params[1]), strings(params[2])];
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i] ?? "";
        if (w.builds.some((b) => b.key === key)) continue;
        const body = z.object({ task: z.string(), name: z.string() }).parse(JSON.parse(bodies[i] ?? "{}"));
        w.builds.push({ key, task: body.task, app: body.name, stage: stages[i] ?? "plan" });
      }
      return { rows: [], rowCount: keys.length };
    }
    if (s.startsWith("insert into build_changes (build_key, app) select")) {
      const [keys, apps] = [strings(params[0]), strings(params[1])];
      const rows = apps.map((_, i) => ({ id: w.nextBuildChangeId++ }));
      for (let i = 0; i < apps.length; i++) w.buildChanges.push({ id: rows[i]?.id ?? 0, build_key: keys[i] ?? "", app: apps[i] ?? "" });
      return { rows, rowCount: apps.length };
    }
    if (s.startsWith("select id, app from build_changes order by build_key, id limit 100")) {
      const rows = [...w.buildChanges].sort((a, b) => a.build_key.localeCompare(b.build_key) || a.id - b.id).slice(0, 100).map((r) => ({ id: r.id, app: r.app }));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("delete from build_changes where id = any($1::bigint[])")) {
      const ids = new Set(numbers(params[0]));
      const before = w.buildChanges.length;
      w.buildChanges = w.buildChanges.filter((r) => !ids.has(r.id));
      return { rows: [], rowCount: before - w.buildChanges.length };
    }
    if (s.startsWith("select after from builds_cursor where id")) return w.buildCursor === null ? empty() : { rows: [{ after: w.buildCursor }], rowCount: 1 };
    if (s.startsWith("insert into builds_cursor")) {
      w.buildCursor = String(params[0]);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("delete from builds_cursor where id")) {
      w.buildCursor = null;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("select after from reconcile_cursor")) return w.reconcileCursor === null ? empty() : { rows: [{ after: w.reconcileCursor }], rowCount: 1 };
    if (s.startsWith("insert into reconcile_cursor")) {
      w.reconcileCursor = String(params[0]);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("delete from reconcile_cursor")) {
      w.reconcileCursor = null;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("delete from auto_deploys where not (app = any($1::text[]))")) {
      const names = strings(params[0]);
      const autos = strings(params[1]);
      const before = w.auto.length;
      w.auto = w.auto.filter((r) => names.includes(r.app) && (r.sha === null || autos.includes(r.app)));
      return { rows: [], rowCount: before - w.auto.length };
    }
    if (s.startsWith("insert into auto_deploys (app, sha, token) select x, null")) {
      for (const app of strings(params[0])) {
        if (!w.auto.some((r) => r.app === app)) w.auto.push({ app, sha: null, token: `t-${app}`, tries: 0, filings: 0, recent: false });
      }
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("select app from auto_deploys")) {
      const after = s.includes("where app > $1") ? String(params[0]) : "";
      const rows = w.auto.filter((r) => r.app > after).map((r) => ({ app: r.app })).sort((a, b) => a.app.localeCompare(b.app));
      return { rows, rowCount: rows.length };
    }
    if (s.startsWith("select sha, token, tries, filings, filed_at is not null") && s.includes("where app = $1")) {
      const r = w.auto.find((x) => x.app === String(params[0]));
      return r ? { rows: [{ ...r }], rowCount: 1 } : empty();
    }
    if (s.startsWith("select 1 from deploys where app = $1 and kind = 'deploy'")) return empty();
    if (s.startsWith("select exists (select 1 from pending_deploys where app = $1")) return { rows: [{ busy: false }], rowCount: 1 };
    if (s.startsWith("update auto_deploys set filed_at = now(), filings = $4")) {
      const r = w.auto.find((x) => x.app === String(params[0]) && x.token === String(params[1]) && x.filings === Number(params[2]));
      if (!r) return empty();
      r.filings = Number(params[3]);
      r.recent = true;
      return { rows: [{ app: r.app }], rowCount: 1 };
    }
    if (s.startsWith("delete from auto_deploys where app = $1 and token = $2")) {
      const before = w.auto.length;
      w.auto = w.auto.filter((r) => !(r.app === String(params[0]) && r.token === String(params[1])));
      return { rows: [], rowCount: before - w.auto.length };
    }
    if (s.startsWith("select effects, more from health_effects where position = $1")) {
      const r = w.healthEffects.get(String(params[0]));
      return r ? { rows: [{ effects: r.effects, more: r.more }], rowCount: 1 } : empty();
    }
    if (s.startsWith("insert into health_effects (position, effects, more) values")) {
      w.healthEffects.set(String(params[0]), { effects: z.array(z.unknown()).parse(JSON.parse(String(params[1]))), more: params[2] === true });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("delete from health_effects")) return empty();
    if (s.startsWith("select after from health_cursor where id")) return w.cursor ? { rows: [{ ...w.cursor }], rowCount: 1 } : empty();
    if (s.startsWith("insert into health_cursor (id, after) values (true, '')")) {
      if (!w.cursor) w.cursor = { after: "" };
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("update health_cursor set after = $1 where id")) {
      if (w.cursor) w.cursor.after = String(params[0]);
      o.onCursor?.(String(params[0]));
      return { rows: [], rowCount: w.cursor ? 1 : 0 };
    }
    if (s.startsWith("delete from health_cursor where id")) {
      w.cursor = undefined;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("select i.id, i.kind, i.detail")) {
      w.incidentReads.push(String(params[0]));
      return empty();
    }
    if (s.startsWith("select 1 from incidents where id = $1")) return empty();
    if (s.startsWith("select a.app, a.asked_at::text as since")) return empty();
    if (s.startsWith("select 1 from deploys where app = $1 limit 1")) return empty();
    if (s.startsWith("select phase, source, after_user, linked_source, linked_user, after_email from people_scan where id")) {
      return w.scan ? { rows: [{ ...w.scan }], rowCount: 1 } : empty();
    }
    if (s.startsWith("delete from people_scan_proposals")) {
      w.proposals.clear();
      return empty();
    }
    if (s.startsWith("delete from people_scan_linked")) {
      w.stagedLinks.clear();
      return empty();
    }
    if (s.startsWith("delete from people_scan_users")) {
      w.stagedUsers = [];
      return empty();
    }
    if (s.startsWith("delete from people_scan_sources")) {
      w.sources = [];
      return empty();
    }
    if (s === "delete from people_scan") {
      w.scan = undefined;
      return empty();
    }
    if (s.startsWith("delete from people_scan where id")) {
      w.scan = undefined;
      return empty();
    }
    if (s.startsWith("insert into people_scan_sources (ordinal, source) values")) {
      w.sources.push({ ordinal: Number(params[0]), source: String(params[1]) });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("insert into people_scan (id, phase, source, after_user) values")) {
      w.scan = { phase: "users", source: String(params[0]), after_user: "", linked_source: "", linked_user: "", after_email: "" };
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("select ordinal, source from people_scan_sources where source = $1")) {
      const row = w.sources.find((x) => x.source === String(params[0]));
      return row ? { rows: [{ ...row }], rowCount: 1 } : empty();
    }
    if (s.startsWith("select source from people_scan_sources where ordinal > $1")) {
      const row = w.sources.filter((x) => x.ordinal > Number(params[0])).sort((a, b) => a.ordinal - b.ordinal)[0];
      return row ? { rows: [{ source: row.source }], rowCount: 1 } : empty();
    }
    if (s.startsWith("insert into people_scan_users")) {
      const [sources, ids, emails, names] = [strings(params[0]), strings(params[1]), strings(params[2]), texts(params[3])];
      for (let i = 0; i < sources.length; i++) {
        const source = sources[i] ?? "", user_id = ids[i] ?? "", email = emails[i] ?? "";
        const key = `${source}/${user_id}`;
        if (!w.stagedUsers.some((u) => `${u.source}/${u.user_id}` === key)) w.stagedUsers.push({ source, user_id, email, display_name: names[i] ?? null });
      }
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("insert into people_scan_linked")) {
      const [sources, ids, people] = [strings(params[0]), strings(params[1]), numbers(params[2])];
      for (let i = 0; i < sources.length; i++) w.stagedLinks.set(`${sources[i] ?? ""}/${ids[i] ?? ""}`, people[i] ?? 0);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("update people_scan set phase = $1")) {
      w.scan = { phase: String(params[0]), source: String(params[1]), after_user: String(params[2]), linked_source: String(params[3]), linked_user: String(params[4]), after_email: String(params[5]) };
      o.onScan?.(w.scan);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("select source, source_user_id, person_id from person_identity where (source, source_user_id) > ($1, $2)")) {
      const [afterSource, afterUser] = [String(params[0]), String(params[1])];
      const rows = [...w.stagedLinks.entries()]
        .map(([key, person_id]) => {
          const at = key.indexOf("/");
          return { source: key.slice(0, at), source_user_id: key.slice(at + 1), person_id };
        })
        .filter((l) => l.source > afterSource || (l.source === afterSource && l.source_user_id > afterUser))
        .sort((a, b) => a.source.localeCompare(b.source) || a.source_user_id.localeCompare(b.source_user_id));
      return { rows, rowCount: rows.length };
    }
    if (s.includes("insert into people_scan_proposals")) {
      const after = String(params[0]);
      const limit = Number(params[1]);
      const emails = [...new Set(w.stagedUsers.map((u) => u.email))].filter((e) => e > after).sort().slice(0, limit);
      for (const email of emails) {
        const group = w.stagedUsers.filter((u) => u.email === email);
        const people = new Set(group.map((u) => w.stagedLinks.get(`${u.source}/${u.user_id}`)).filter((p): p is number => p !== undefined));
        if (people.size > 1 || (people.size === 0 && new Set(group.map((u) => u.source)).size < 2)) continue;
        const members = group.filter((u) => !w.stagedLinks.has(`${u.source}/${u.user_id}`)).map((u) => ({ source: u.source, user_id: u.user_id, display_name: u.display_name }));
        if (!members.length || w.proposals.has(email)) continue;
        w.proposals.set(email, { email, display_name: group.find((u) => u.display_name)?.display_name ?? null, person_id: people.size ? [...people][0] ?? null : null, members });
      }
      return { rows: [{ n: emails.length, last: emails.at(-1) ?? null }], rowCount: 1 };
    }
    if (s.startsWith("select email, display_name, person_id, members from people_scan_proposals")) {
      const rows = [...w.proposals.values()].sort((a, b) => a.email.localeCompare(b.email)).slice(0, 100);
      return { rows: rows.map((p) => ({ email: p.email, display_name: p.display_name, person_id: p.person_id, members: p.members })), rowCount: rows.length };
    }
    if (s.includes("insert into person_identity")) {
      const Todo = z.array(z.object({ email: z.string(), display_name: z.string().nullable(), person_id: z.number().nullable(), members: z.array(z.object({ source: z.string(), user_id: z.string(), display_name: z.string().nullable() })) }));
      const todo = Todo.parse(JSON.parse(String(params[0])));
      let count = 0;
      let nextPerson = Math.max(0, ...w.links.values()) + 1;
      for (const group of todo) {
        const person = group.person_id ?? nextPerson++;
        for (const m of group.members) if (!w.links.has(`${m.source}/${m.user_id}`)) {
          w.links.set(`${m.source}/${m.user_id}`, person);
          count++;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (s.startsWith("delete from people_scan_proposals where email = any($1::text[])")) {
      for (const email of strings(params[0])) w.proposals.delete(email);
      return empty();
    }
    throw new Error(`fake query not handled: ${s.slice(0, 120)}`);
  };
  const host = async (fn: string, raw: unknown): Promise<unknown> => {
    if (depth > 0) w.hostCallsInTx.push(fn);
    if (fn === "apps.previewable") return { apps: o.previewApps ?? [] };
    if (fn === "apps.previews") return { previews: w.live.map((p) => ({ ...p })) };
    if (fn === "apps.preview_put") {
      const a = z.object({ app: z.string(), pr: z.number(), sha: z.string() }).parse(raw);
      w.previewPuts.push(a.pr);
      const held = o.onPreviewPut?.(a);
      if (held) return held;
      const name = `${a.app}-pr-${a.pr}`;
      if (!w.live.some((p) => p.name === name && p.sha === a.sha)) w.live.push({ name, app: a.app, pr: a.pr, sha: a.sha, state: "healthy", url: `https://pr-${a.pr}.${a.app}.example.com` });
      return { name, state: "healthy" };
    }
    if (fn === "apps.preview_remove") {
      const a = z.object({ app: z.string(), pr: z.number() }).parse(raw);
      w.live = w.live.filter((p) => p.name !== `${a.app}-pr-${a.pr}`);
      return { name: `${a.app}-pr-${a.pr}` };
    }
    if (fn === "apps.auto_deploying") return o.autoApps ?? [];
    if (fn === "apps.file") {
      const f = z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()), key: z.string() }).parse(raw);
      w.fileCalls.push(f);
      o.onFile?.(f);
      return { watching: true };
    }
    if (fn === "apps.health") return o.healthLooks ?? [];
    if (fn === "incident.open") return { open: [] };
    if (fn === "incident.raise" || fn === "incident.resolve") return { state: "closed" };
    if (fn === "tasks.find") {
      const a = z.object({ task: z.string().optional(), number: z.number().optional() }).parse(raw);
      if (o.onTasksFind) return await o.onTasksFind(a);
      const tasks = (o.tasks ?? []).filter((t) => (a.task !== undefined ? t.task.toLowerCase() === a.task.toLowerCase() : t.number === a.number));
      return { tasks };
    }
    if (fn === "warehouse.read") {
      const a = z.object({ sql: z.string(), params: z.array(z.unknown()) }).parse(raw);
      w.warehouseCalls.push(a);
      if (a.sql.includes("information_schema.columns")) return { rows: (o.userSources ?? []).map((x) => ({ s: `src_${x.source}` })) };
      const source = /from src_([a-z][a-z0-9_]{0,39})\.users/.exec(a.sql)?.[1];
      if (!source) throw new Error(`fake warehouse query not handled: ${a.sql}`);
      if (o.failSources?.includes(source)) throw new Error(`relation "src_${source}.users" does not exist`);
      if (o.transientSources?.includes(source)) throw new Error("connection terminated unexpectedly");
      if (o.columnErrorSources?.includes(source)) throw new Error('column "email" does not exist');
      const users = (o.userSources ?? []).find((x) => x.source === source)?.users ?? [];
      const rows = users
        .filter((u) => u.user_id > String(a.params[0] ?? ""))
        .sort((x, y) => x.user_id.localeCompare(y.user_id))
        .map((u) => ({ user_id: u.user_id, r: { ...u } }));
      return { rows };
    }
    throw new Error(`fake host not handled: ${fn}`);
  };
  const ctx = {
    call: { deadline, signal: new AbortController().signal },
    db: {
      query,
      tx: async <T>(fn: (q: { query: typeof query }) => Promise<T>): Promise<T> => {
        depth++;
        try {
          return await fn({ query });
        } finally {
          depth--;
        }
      },
    },
    host,
  } as unknown as HostApi;
  return { ctx };
}

const runPass = async (ctx: HostApi, events: unknown[]): Promise<SeenEffect[]> => {
  const r = await worker.ops?.subscriber?.("apps-platform.on_previews", { events }, ctx);
  return z.array(Effect).parse(r);
};

afterEach(() => setSystemTime());

test("on_previews stops at its budget, keeps preview host calls out of transactions, and continues the rest in apps-platform.due", async () => {
  setSystemTime(new Date(BASE));
  let deadline = BASE + 8000;
  let advanced = false;
  const o: Opts = {
    previewApps: [{ app: "dash", repo: "Example-Org/dash", branch: "main", host: "dash.example.com" }],
    live: [
      { name: "dash-pr-2", app: "dash", pr: 2, sha: SHA2, state: "healthy", url: "https://pr-2.dash.example.com" },
    ],
    prs: { "example-org/dash": [{ number: 1, head: SHA1 }, { number: 2, head: SHA2 }] },
    onPreviewPut: (a) => {
      if (a.pr === 1 && !advanced) {
        advanced = true;
        setSystemTime(new Date(BASE + 3500));
      }
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const first = await runPass(ctx, [{ position: "tick-1", kind: "apps-platform.tick", body: { name: "previews" } }]);
  expect(Date.now()).toBeLessThan(deadline);
  expect(first.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([{ position: "tick-1", kind: "emit", event: DUE, body: {} }]);
  expect(first.filter((e) => e.kind === "call")).toEqual([]);
  expect(w.hostCallsInTx).toEqual([]);
  expect(w.previewPuts).toEqual([1]);
  expect(w.notes.some((n) => n.name === "dash-pr-1")).toBe(true);
  expect(w.notes.some((n) => n.name === "dash-pr-2")).toBe(false);
  expect(w.receipts.get("tick-1")?.more).toBe(true);

  deadline = Date.now() + 30_000;
  const second = await runPass(ctx, [{ position: "due-1", kind: DUE, body: {} }]);
  expect(second.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(second.filter((e) => e.kind === "call").map((e) => e.args?.number)).toEqual([1, 2]);
  expect(w.hostCallsInTx).toEqual([]);
  expect(w.previewPuts).toEqual([1]);
  expect(w.notes.map((n) => n.name).sort()).toEqual(["dash-pr-1", "dash-pr-2"]);
  expect(w.notes.every((n) => typeof n.said === "string")).toBe(true);
  expect(w.live.map((p) => p.name)).toContain("dash-pr-2");
});

test("reconcile files the asks that fit and leaves the rest unclaimed for the due continuation", async () => {
  setSystemTime(new Date(BASE));
  let deadline = BASE + 8000;
  let advanced = false;
  const o: Opts = {
    autoApps: [
      { app: "a", repo: "example-org/dash", branch: "main", auto: true, first: true },
      { app: "b", repo: "example-org/dash", branch: "main", auto: true, first: true },
    ],
    auto: [
      { app: "a", sha: SHA1, token: "ta", tries: 0, filings: 0, recent: false },
      { app: "b", sha: SHA2, token: "tb", tries: 0, filings: 0, recent: false },
    ],
    onFile: () => {
      if (!advanced) {
        advanced = true;
        setSystemTime(new Date(BASE + 3000));
      }
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const first = await runPass(ctx, [{ position: "due-r1", kind: DUE, body: {} }]);
  expect(Date.now()).toBeLessThan(deadline);
  expect(first.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([{ position: "due-r1", kind: "emit", event: DUE, body: {} }]);
  expect(w.fileCalls.map((f) => f.args.name)).toEqual(["a"]);
  expect(w.auto.find((r) => r.app === "a")).toMatchObject({ filings: 1, recent: true });
  expect(w.auto.find((r) => r.app === "b")).toMatchObject({ filings: 0, recent: false });

  deadline = Date.now() + 30_000;
  const second = await runPass(ctx, [{ position: "due-r2", kind: DUE, body: {} }]);
  expect(second.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.fileCalls.map((f) => f.args.name)).toEqual(["a", "b"]);
  expect(w.auto.find((r) => r.app === "b")).toMatchObject({ filings: 1, recent: true });
});

test("a health sweep stops at the deadline, records its app cursor, and the due continuation resumes after it", async () => {
  setSystemTime(new Date(BASE));
  let deadline = BASE + 8000;
  let moved = false;
  const o: Opts = {
    healthLooks: [
      { name: "a", grace_sec: 60, liveness: true, held: true },
      { name: "b", grace_sec: 60, liveness: true, held: true },
    ],
    onCursor: (after) => {
      if (after === "a" && !moved) {
        moved = true;
        setSystemTime(new Date(BASE + 3500));
      }
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const first = await runPass(ctx, [{ position: "ht1", kind: "apps-platform.tick", body: { name: "health" } }]);
  expect(Date.now()).toBeLessThan(deadline);
  expect(first.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([{ position: "ht1", kind: "emit", event: DUE, body: { health: true } }]);
  expect(w.cursor).toEqual({ after: "a" });
  expect(w.incidentReads).toEqual(["a"]);

  deadline = Date.now() + 30_000;
  const second = await runPass(ctx, [{ position: "due-h1", kind: DUE, body: { health: true } }]);
  expect(second.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.cursor).toBeUndefined();
  expect(w.incidentReads).toEqual(["a", "b"]);
});

test("the people scan resumes from its durable source cursor and writes proposals once", async () => {
  setSystemTime(new Date(BASE));
  let moved = false;
  const o: Opts = {
    userSources: [
      { source: "slack", users: [{ user_id: "U1", email: "Ada@X.test", display_name: "Ada L" }, { user_id: "U2", email: "solo@x.test" }] },
      { source: "github", users: [{ user_id: "g1", email: "ada@x.test" }] },
    ],
    onScan: (scan) => {
      if (scan.source === "github" && !moved) {
        moved = true;
        setSystemTime(new Date(BASE + 3500));
      }
    },
  };
  const w = world(o);
  let deadline = BASE + 8000;
  const { ctx } = makeCtx(w, o, () => deadline);
  const first = await runPass(ctx, [{ position: "pt1", kind: "apps-platform.tick", body: { name: "people" } }]);
  expect(Date.now()).toBeLessThan(deadline);
  expect(first.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([{ position: "pt1", kind: "emit", event: DUE, body: { people: true } }]);
  expect(w.scan).toMatchObject({ phase: "users", source: "github", after_user: "" });
  expect(w.warehouseCalls.filter((c) => c.sql.includes("from src_slack.users")).length).toBe(1);
  expect(w.warehouseCalls.filter((c) => c.sql.includes("from src_github.users")).length).toBe(0);

  deadline = Date.now() + 30_000;
  const second = await runPass(ctx, [{ position: "due-p1", kind: DUE, body: { people: true } }]);
  expect(second.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.scan).toBeUndefined();
  expect(w.warehouseCalls.filter((c) => c.sql.includes("from src_slack.users")).length).toBe(1);
  expect(w.warehouseCalls.filter((c) => c.sql.includes("from src_github.users")).length).toBe(1);
  expect([...w.links.values()].sort()).toEqual([1, 1]);
  expect(w.hostCallsInTx).toEqual([]);
});

test("a cut build task lookup leaves preview notes and build progress durable independently", async () => {
  setSystemTime(new Date(BASE));
  let deadline = BASE + 8000;
  let cut = false;
  const o: Opts = {
    previewApps: [{ app: "dash", repo: "Example-Org/dash", branch: "main", host: "dash.example.com" }],
    prs: { "example-org/dash": [{ number: 1, head: SHA1 }] },
    builds: [
      { key: "dash", task: "T-1", app: "dash", stage: "build" },
      { key: "other", task: "T-2", app: "other", stage: "build" },
    ],
    tasks: [
      { task: "00000000-0000-0000-0000-000000000001", number: 1, status: "cancelled" },
      { task: "00000000-0000-0000-0000-000000000002", number: 2, status: "cancelled" },
    ],
    onTasksFind: (a) => {
      if (a.number === 1 && !cut) {
        cut = true;
        return new Promise(() => {});
      }
      const found = (o.tasks ?? []).find((t) => t.number === a.number);
      return { tasks: found ? [found] : [] };
    },
    onPreviewPut: () => {
      deadline = Date.now() + 5005;
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const first = await runPass(ctx, [{ position: "tick-b1", kind: "apps-platform.tick", body: { name: "previews" } }]);
  expect(w.previewPuts).toEqual([1]);
  expect(w.notes.some((n) => n.name === "dash-pr-1")).toBe(true);
  expect(w.receipts.get("tick-b1")?.more).toBe(true);
  expect(w.buildCursor).toBe("T-1");
  expect(w.hostCallsInTx).toEqual([]);

  deadline = Date.now() + 30_000;
  const second = await runPass(ctx, [{ position: "due-b1", kind: DUE, body: {} }]);
  expect(w.builds.map((b) => b.key)).toEqual(["dash"]);
  expect(w.buildCursor).toBeNull();
  expect(second.filter((e) => e.kind === "emit" && e.event === "app.changed").map((e) => z.object({ app: z.string() }).parse(e.body).app)).toEqual(["other"]);
  expect(w.hostCallsInTx).toEqual([]);
});

test("a task reopened after the build lookup keeps its build", async () => {
  setSystemTime(new Date(BASE));
  const deadline = BASE + 30_000;
  let lookups = 0;
  const o: Opts = {
    builds: [{ key: "dash", task: "T-1", app: "dash", stage: "build" }],
    onTasksFind: (a) => {
      if (a.number !== 1) return { tasks: [] };
      lookups++;
      return { tasks: [{ task: "00000000-0000-0000-0000-000000000001", number: 1, status: lookups === 1 ? "cancelled" : "open" }] };
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const result = await runPass(ctx, [{ position: "tick-r1", kind: "apps-platform.tick", body: { name: "previews" } }]);
  expect(lookups).toBe(2);
  expect(w.builds.map((b) => b.key)).toEqual(["dash"]);
  expect(w.buildChanges).toEqual([]);
  expect(result.filter((e) => e.kind === "emit" && e.event === "app.changed")).toEqual([]);
  expect(w.buildCursor).toBeNull();
  expect(w.hostCallsInTx).toEqual([]);
});

test("preview progress advances past a failing preview_put across continuations", async () => {
  setSystemTime(new Date(BASE));
  let deadline = BASE + 8000;
  let moved = false;
  const o: Opts = {
    previewApps: [{ app: "dash", repo: "Example-Org/dash", branch: "main", host: "dash.example.com" }],
    prs: { "example-org/dash": [{ number: 1, head: SHA1 }, { number: 2, head: SHA2 }] },
    onPreviewPut: (a) => {
      if (a.pr === 1 && !moved) {
        moved = true;
        setSystemTime(new Date(BASE + 3500));
        throw new Error("preview name too long");
      }
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const first = await runPass(ctx, [{ position: "tick-p1", kind: "apps-platform.tick", body: { name: "previews" } }]);
  expect(w.previewPuts).toEqual([1]);
  expect(w.previewCursor).toEqual({ after: "dash-pr-1", retry: "" });
  expect(w.receipts.get("tick-p1")?.more).toBe(true);
  expect(w.notes.some((n) => n.name === "dash-pr-2")).toBe(false);

  deadline = Date.now() + 30_000;
  const second = await runPass(ctx, [{ position: "due-p1", kind: DUE, body: {} }]);
  expect(second.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.previewPuts).toEqual([1, 2]);
  expect(w.previewCursor).toBeNull();
  expect(w.notes.map((n) => n.name).sort()).toEqual(["dash-pr-1", "dash-pr-2"]);
});

test("a deadline-cut preview_put is retried once by the next continuation", async () => {
  setSystemTime(new Date(BASE));
  let deadline = BASE + 5100;
  let attempts = 0;
  const o: Opts = {
    previewApps: [{ app: "dash", repo: "Example-Org/dash", branch: "main", host: "dash.example.com" }],
    prs: { "example-org/dash": [{ number: 1, head: SHA1 }, { number: 2, head: SHA2 }] },
    onPreviewPut: (a) => {
      if (a.pr === 1 && attempts++ === 0) return new Promise(() => {});
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const first = await runPass(ctx, [{ position: "tick-c1", kind: "apps-platform.tick", body: { name: "previews" } }]);
  expect(first.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([{ position: "tick-c1", kind: "emit", event: DUE, body: {} }]);
  expect(w.previewCursor).toEqual({ after: "", retry: "dash-pr-1" });
  expect(w.previewPuts).toEqual([1]);

  deadline = Date.now() + 30_000;
  const second = await runPass(ctx, [{ position: "due-c1", kind: DUE, body: {} }]);
  expect(second.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.previewPuts).toEqual([1, 1, 2]);
  expect(w.previewCursor).toBeNull();
  expect(w.notes.map((n) => n.name).sort()).toEqual(["dash-pr-1", "dash-pr-2"]);
});

test("a preview_put cut twice settles so later previews can start", async () => {
  setSystemTime(new Date(BASE));
  let deadline = BASE + 5100;
  const o: Opts = {
    previewApps: [{ app: "dash", repo: "Example-Org/dash", branch: "main", host: "dash.example.com" }],
    prs: { "example-org/dash": [{ number: 1, head: SHA1 }, { number: 2, head: SHA2 }, { number: 3, head: "3".repeat(40) }] },
    onPreviewPut: (a) => {
      if (a.pr === 1) return new Promise(() => {});
    },
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  await runPass(ctx, [{ position: "tick-c2", kind: "apps-platform.tick", body: { name: "previews" } }]);
  expect(w.previewCursor).toEqual({ after: "", retry: "dash-pr-1" });

  await runPass(ctx, [{ position: "due-c2", kind: DUE, body: {} }]);
  expect(w.previewCursor).toEqual({ after: "dash-pr-1", retry: "" });
  expect(w.previewPuts).toEqual([1, 1]);

  deadline = Date.now() + 30_000;
  const third = await runPass(ctx, [{ position: "due-c3", kind: DUE, body: {} }]);
  expect(w.previewPuts).toEqual([1, 1, 2, 3]);
  expect(w.previewCursor).toBeNull();
  expect(third.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.notes.map((n) => n.name).sort()).toEqual(["dash-pr-1", "dash-pr-2", "dash-pr-3"]);
});

test("the people scan skips a staged source whose users read fails and finishes", async () => {
  setSystemTime(new Date(BASE));
  const deadline = BASE + 30_000;
  const o: Opts = {
    userSources: [
      { source: "slack", users: [{ user_id: "U1", email: "ada@x.test" }] },
      { source: "github", users: [{ user_id: "g1", email: "ada@x.test" }] },
      { source: "linear", users: [{ user_id: "l1", email: "ada@x.test" }] },
    ],
    failSources: ["slack"],
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  const result = await runPass(ctx, [{ position: "pt-fail", kind: "apps-platform.tick", body: { name: "people" } }]);
  expect(result.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.scan).toBeUndefined();
  expect(w.warehouseCalls.some((c) => c.sql.includes("from src_slack.users"))).toBe(true);
  expect(w.warehouseCalls.some((c) => c.sql.includes("from src_github.users"))).toBe(true);
  expect(w.warehouseCalls.some((c) => c.sql.includes("from src_linear.users"))).toBe(true);
  expect([...w.links.values()].sort()).toEqual([1, 1]);
  expect(w.hostCallsInTx).toEqual([]);
});

test("the people scan retries a transient source read instead of skipping it", async () => {
  setSystemTime(new Date(BASE));
  const deadline = BASE + 30_000;
  const o: Opts = {
    userSources: [
      { source: "slack", users: [{ user_id: "U1", email: "ada@x.test" }] },
      { source: "github", users: [{ user_id: "g1", email: "ada@x.test" }] },
    ],
    transientSources: ["slack"],
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  await runPass(ctx, [{ position: "pt-transient", kind: "apps-platform.tick", body: { name: "people" } }]);
  expect(w.scan).toMatchObject({ phase: "users", source: "slack", after_user: "" });
  expect(w.warehouseCalls.some((c) => c.sql.includes("from src_slack.users"))).toBe(true);
  expect(w.warehouseCalls.some((c) => c.sql.includes("from src_github.users"))).toBe(false);

  o.transientSources = [];
  const second = await runPass(ctx, [{ position: "pt-transient-2", kind: "apps-platform.tick", body: { name: "people" } }]);
  expect(second.filter((e) => e.kind === "emit" && e.event === DUE)).toEqual([]);
  expect(w.scan).toBeUndefined();
  expect([...w.links.values()].sort()).toEqual([1, 1]);
});

test("the people scan does not skip a source on a column error", async () => {
  setSystemTime(new Date(BASE));
  const deadline = BASE + 30_000;
  const o: Opts = {
    userSources: [
      { source: "slack", users: [{ user_id: "U1", email: "ada@x.test" }] },
      { source: "github", users: [{ user_id: "g1", email: "ada@x.test" }] },
    ],
    columnErrorSources: ["slack"],
  };
  const w = world(o);
  const { ctx } = makeCtx(w, o, () => deadline);
  await runPass(ctx, [{ position: "pt-column", kind: "apps-platform.tick", body: { name: "people" } }]);
  expect(w.scan).toMatchObject({ phase: "users", source: "slack", after_user: "" });
  expect(w.warehouseCalls.some((c) => c.sql.includes("from src_slack.users"))).toBe(true);
  expect(w.warehouseCalls.some((c) => c.sql.includes("from src_github.users"))).toBe(false);
});

test("the people scan clears the email cursor when skipping a source", async () => {
  setSystemTime(new Date(BASE));
  const deadline = BASE + 30_000;
  const o: Opts = {
    userSources: [
      { source: "slack", users: [{ user_id: "U1", email: "ada@x.test" }] },
      { source: "github", users: [{ user_id: "g1", email: "ada@x.test" }] },
    ],
    failSources: ["slack"],
    transientSources: ["github"],
  };
  const w = world(o);
  w.scan = { phase: "users", source: "slack", after_user: "U0", linked_source: "", linked_user: "", after_email: "stale@x.test" };
  w.sources = [
    { ordinal: 1, source: "slack" },
    { ordinal: 2, source: "github" },
  ];
  const { ctx } = makeCtx(w, o, () => deadline);
  await runPass(ctx, [{ position: "pt-skip-email", kind: "apps-platform.tick", body: { name: "people" } }]);
  expect(w.scan).toEqual({ phase: "users", source: "github", after_user: "", linked_source: "", linked_user: "", after_email: "" });
});
