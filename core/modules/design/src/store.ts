// Runs, evidence and issue notes in mod_design (ported from modules/design/service/src/store.ts: SQLite and a volume became tables).
import { randomBytes } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { isMap, repoArg } from "@aidenhq/core-sdk";
import { NAME, PUT_MAX } from "./evidence-limits.ts";

type Query = HostApi["db"]["query"];
export const PASS_MS = 2 * 3_600_000;
const RETENTION_DAYS = 30;
const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", json: "application/json", md: "text/markdown", diff: "text/x-diff", webm: "video/webm" };
const MARKER = /^aidenhq-ui:(design:([a-z][a-z0-9-]{1,30})|bug:([a-z][a-z0-9-]{1,30}):[0-9a-f]{12})$/;
const KINDS = ["review", "scan", "pass"];
const HEAD = "id, target, kind, app, task, agent, model, status, started, ended, cost_usd, depth, mode, trigger, why, slot";

const newId = () => `r-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v));
const head = (r: Record<string, unknown>) => ({ ...r, started: iso(r.started), ended: iso(r.ended) });

/** A review an agent starts. A pass's reviewer names that pass's run (its task says which): the run is claimed exactly or the call fails, never a second run. */
export async function startRun(q: Query, a: { target: string; kind: string; model: string; app?: string; run?: string; task?: string; agent: string }): Promise<{ run: string }> {
  if (!a.target || !a.model) throw new Error("target and model are required");
  if (!KINDS.includes(a.kind)) throw new Error(`kind is one of ${KINDS.join(", ")}`);
  if (a.kind === "pass") {
    if (!a.app || !a.run) throw new Error("a pass's run is the one its task names: pass app and run");
    const bound = await q("update runs set agent = $3, task = $4, model = $5, target = $6 where id = $1 and kind = 'pass' and slot = 1 and app = $2 and agent = '' returning id", [a.run, a.app, a.agent, a.task ?? null, a.model, a.target]);
    if (!bound.rowCount) throw new Error(`run ${a.run} is not a waiting pass of ${a.app}: it was stopped, is taken or is stale`);
    return { run: a.run };
  }
  const id = newId();
  await q("insert into runs (id, target, kind, app, task, agent, model, status) values ($1,$2,$3,$4,$5,$6,$7,'running')", [id, a.target, a.kind, a.app ?? null, a.task ?? null, a.agent, a.model]);
  return { run: id };
}

async function own(q: Query, run: string, agent: string) {
  const r = (await q("select agent, status from runs where id = $1", [run])).rows[0];
  if (!r) throw new Error(`no run ${run}`);
  if (r.agent !== agent) throw new Error(`run ${run} belongs to another agent`);
  if (r.status !== "running") throw new Error(`run ${run} is finished`);
}

export async function putEvidence(q: Query, run: string, agent: string, files: { name: string; data: string }[]): Promise<{ stored: number }> {
  await own(q, run, agent);
  if (!files.length) throw new Error("files is a list of { name, data }");
  const decoded = files.map((f) => {
    if (!NAME.test(f.name)) throw new Error(`file name ${f.name.slice(0, 60)} isn't allowed (letters, digits, . _ -, ending .png .jpg .webp .json .md .diff or .webm)`);
    return { name: f.name, bytes: Buffer.from(f.data, "base64") };
  });
  if (decoded.reduce((n, f) => n + f.bytes.length, 0) > PUT_MAX) throw new Error("a call takes at most 8 MB; put fewer files per call");
  for (const f of decoded) await q("insert into evidence (run, name, data) values ($1,$2,$3) on conflict (run, name) do update set data = excluded.data", [run, f.name, f.bytes.toString("base64")]);
  return { stored: decoded.length };
}

/** Ends the run with its report; a pass frees its app's slot. */
export async function finishRun(q: Query, run: string, agent: string, report: Record<string, unknown>): Promise<{ url: string }> {
  await own(q, run, agent);
  const cost = typeof report.cost_usd === "number" ? report.cost_usd : null;
  await q("update runs set status = 'done', ended = now(), cost_usd = $2, report = $3, slot = null where id = $1", [run, cost, JSON.stringify(report)]);
  return { url: `/design/runs/${run}` };
}

export async function runs(q: Query, a: { app?: string; limit?: number }): Promise<{ runs: unknown[] }> {
  const n = Math.min(Math.max(Math.trunc(a.limit ?? 20) || 20, 1), 200);
  const rows = a.app ? await q(`select ${HEAD} from runs where app = $1 order by started desc limit $2`, [a.app, n]) : await q(`select ${HEAD} from runs order by started desc limit $1`, [n]);
  return { runs: rows.rows.map(head) };
}

export async function runOf(q: Query, run: string): Promise<{ run: unknown; report: unknown; files: string[]; issues: unknown[] }> {
  const r = (await q(`select ${HEAD}, report from runs where id = $1`, [run])).rows[0];
  if (!r) throw new Error(`no run ${run}`);
  const { report, ...rest } = r;
  const files = (await q("select name from evidence where run = $1 order by name", [run])).rows.map((x) => String(x.name));
  const issues = typeof rest.app === "string" ? (await q("select app, repo, marker, number from issues where app = $1 order by marker", [rest.app])).rows : [];
  return { run: head(rest), report: report ?? null, files, issues };
}

const TEXT = new Set(["json", "md", "diff"]);

/** A run's file: a picture or recording as base64 `data`, a report, notes or diff as `text` (a model reads it as it is); `as`
 * "bytes" (the box's `ui-review get`) gives every file as base64 `data`, cut at bytes. */
export async function image(q: Query, run: string, name: string, part?: { offset: number; length: number }, as: "read" | "bytes" = "read"): Promise<{ data: string; type: string; size: number } | { text: string; type: string; size: number; next: number }> {
  if (!NAME.test(name)) throw new Error("no such file");
  const r = (await q("select data from evidence where run = $1 and name = $2", [run, name])).rows[0];
  if (typeof r?.data !== "string") throw new Error(`run ${run} has no ${name}`);
  const data = Buffer.from(r.data, "base64");
  const at = Math.max(0, Math.trunc(part?.offset ?? 0));
  const slice = part ? data.subarray(at, at + Math.max(0, Math.trunc(part.length))) : data;
  const ext = name.slice(name.lastIndexOf(".") + 1);
  const type = TYPES[ext] ?? "application/octet-stream";
  if (as === "bytes" || !TEXT.has(ext)) return { data: slice.toString("base64"), type, size: data.length };
  // A part never splits a character: it ends before one that runs past it, and `next` is where the following part starts.
  let end = at + slice.length;
  while (end > at && end < data.length && ((data[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: data.subarray(at, end).toString("utf8"), type, size: data.length, next: end };
}

export async function noteIssue(q: Query, i: { app: string; marker: string; repo: string; number: number }) {
  const m = MARKER.exec(i.marker);
  if (!m || (m[2] ?? m[3]) !== i.app) throw new Error(`marker is aidenhq-ui:design:${i.app.slice(0, 40)} or aidenhq-ui:bug:${i.app.slice(0, 40)}:<12 hex>, as ui-review issue-body prints it`);
  const repo = repoArg(i.repo).toLowerCase();
  await q("insert into issues (app, repo, marker, number) values ($1,$2,$3,$4) on conflict (app, repo, marker) do update set number = excluded.number", [i.app, repo, i.marker, i.number]);
  return { app: i.app, repo, marker: i.marker, number: i.number };
}

/** What an app's passes of the last 24 hours cost. */
export async function spentToday(q: Query, app: string): Promise<number> {
  return Number((await q("select coalesce(sum(cost_usd), 0) as usd from runs where kind = 'pass' and app = $1 and started > now() - interval '1 day'", [app])).rows[0]?.usd ?? 0);
}

/** The pass holding an app's slot, if any: one past PASS_MS no longer holds it, though a view (`stale`) still shows it until a claim clears it. */
export async function activePass(q: Query, app: string, stale = false): Promise<{ id: string; started: string } | undefined> {
  const r = (await q(`select id, started from runs where kind = 'pass' and slot = 1 and app = $1${stale ? "" : " and started > now() - ($2 || ' milliseconds')::interval"}`, stale ? [app] : [app, String(PASS_MS)])).rows[0];
  return r ? { id: String(r.id), started: new Date(String(r.started)).toISOString() } : undefined;
}

/** Claims an app's pass slot. */
export async function claimPass(q: Query, a: { app: string; target: string; model: string; depth: string; mode: string; trigger: string; capUsd: number }): Promise<{ run: string } | { running: string } | { capped: number }> {
  await q("update runs set status = 'failed', why = 'it ran past two hours', ended = now(), slot = null where kind = 'pass' and slot = 1 and started < now() - ($1 || ' milliseconds')::interval", [String(PASS_MS)]);
  // The app's day cap: what its passes of the last 24 hours cost; a cap of 0 runs none.
  const spent = await spentToday(q, a.app);
  if (a.capUsd <= 0 || spent >= a.capUsd) return { capped: spent };
  const id = newId();
  const r = await q("insert into runs (id, target, kind, app, model, status, depth, mode, trigger, slot) values ($1,$2,'pass',$3,$4,'running',$5,$6,$7,1) on conflict (app) where kind = 'pass' and slot = 1 do nothing returning id", [id, a.target, a.app, a.model, a.depth, a.mode, a.trigger]);
  if (r.rowCount) return { run: id };
  return { running: String((await activePass(q, a.app))?.id) };
}

/** Frees an app's pass slot: a stop. Returns the run, or undefined when none holds it. */
export async function stopPass(q: Query, app: string): Promise<string | undefined> {
  const r = await q("update runs set status = 'stopped', why = 'stopped by the owner', ended = now(), slot = null where kind = 'pass' and slot = 1 and app = $1 returning id", [app]);
  return r.rowCount ? String(r.rows[0]?.id) : undefined;
}

/** Older than 30 days goes, except each app's (or, with no app, each target's) latest finished run. */
export async function sweep(q: Query): Promise<void> {
  await q(
    `delete from runs where started < now() - ($1 || ' days')::interval and id not in (
       select id from (select id, row_number() over (partition by coalesce(app, target) order by started desc) as n from runs where status = 'done') x where n = 1)`,
    [String(RETENTION_DAYS)],
  );
}

export { isMap };
