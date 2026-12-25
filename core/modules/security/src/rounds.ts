// The scan's trigger and its pass. A round is one pass over every target: the product repo (else the instance repo, else the
// first app) is the anchor, whose check also inventories the host and every running image; each other repo and each app is a
// check of its own, run one after another. A round is recorded once, as one pass, when every check has ended, so `scan_done`
// (and the triage run it wakes) comes once per round, and `settle` sees the whole inventory. Checks start from the hourly tick
// (`ticks:`), and a finished check of the open round asks (`security.due`, from the DB-only `check.finished` handler) for it to move on at once. A check that ends with no receipt (a host restart mid-run, or one
// the kernel no longer holds) is retried with a fresh check key, up to `MAX_ATTEMPTS` attempts in total; a fail receipt fails its
// target at once. A check's result is read back from the kernel's record of it and its receipt verified before it counts (as
// code review's runs are): nothing a worker says becomes a scan.
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { isMap, isPassCut, passRead, passRoom, text, z, type HostApi } from "@aidenhq/core-sdk";
import { reportHealth } from "./health.ts";
import { waitingGroups } from "./judge.ts";
import { record, writePass } from "./record.ts";
import { findingId, kindOf, MAX_FINDINGS, parseResult } from "./result.ts";

const ANCHOR = "scan";
const OTHER = "scan-repo";
// A round starts once a day (the tick is hourly so a missed one is made up).
const EVERY_HOURS = 20;
// A check's own deadline is the manifest's `timeout_min`; one still running well past it is stopped and its target left unverified.
const RUNNING_HOURS = 4;
const STRANDED = "15 minutes";
const MAX_ATTEMPTS = 3;
// A settle that is refused or cannot complete must not hold the scanner open: after this long the round fails and the next starts.
const SETTLE_WAIT = "90 minutes";

type DueEffect = { position: string; kind: "emit"; event: "security.due"; body: Record<string, never> };
export type CallEffect = { position: string; kind: "call"; connection: "security"; tool: "security_record_scan"; ref: string; args: { round: number } };
// `also`: the other targets that name this same tree, which share its scan (each keeps its own findings under its own name).
type Target = { target: string; repo: string; branch?: string; anchor: boolean; also: string[] };
type Query = HostApi["db"]["query"];

const Settings = z.record(z.string(), z.object({ value: z.unknown() }).optional());
const Heads = z.array(z.object({ repo: z.string(), branch: z.string().optional(), sha: z.string().optional(), error: z.string().optional() }));
const AppRepos = z.array(z.object({ app: z.string(), repo: z.string(), branch: z.string().optional() }));

/** Every target a round scans, the anchor first: the product repo (else the instance repo, else the first app), the instance repo, each app's repo. */
async function targetsOf(ctx: HostApi): Promise<Target[]> {
  const set = Settings.parse(await ctx.host("settings.read", { keys: ["instance_repo", "github_product_repo"] }));
  const repo = (k: string): string => {
    const v = set[k]?.value;
    return typeof v === "string" ? v.trim() : "";
  };
  return [
    ...(repo("github_product_repo") ? [{ target: "repo:product", repo: repo("github_product_repo") }] : []),
    ...(repo("instance_repo") ? [{ target: "repo:instance", repo: repo("instance_repo") }] : []),
    ...AppRepos.parse(await ctx.host("checks.app_repos", {})).map((a) => ({ target: `app:${a.app}`, repo: a.repo, ...(a.branch ? { branch: a.branch } : {}) })),
  ].map((t) => ({ ...t, anchor: false, also: [] }));
}

/** Starts a round when none is open and the last began over `EVERY_HOURS` ago. A round that cannot be laid is recorded as a failed pass, with why. */
async function maybeStart(ctx: HostApi): Promise<void> {
  const due = async (q: Query) => (await q(`select 1 where not exists (select 1 from rounds where recorded_at is null) and not exists (select 1 from rounds where started_at > now() - interval '${EVERY_HOURS} hours')`)).rowCount > 0;
  if (!(await due(ctx.db.query))) return;
  const failed = async (why: string) => void (await writePass(ctx.db.query, { finishedAt: null, written: 0, failure: why.slice(0, 500), notes: [] }));
  let targets: Target[];
  let heads: z.infer<typeof Heads>;
  try {
    targets = await targetsOf(ctx);
    if (!targets.length) return await failed("no scan ran: this install has no product repo, instance repo or app to inventory the host and images from");
    heads = Heads.parse(await ctx.host("checks.heads", { repos: targets.map((t) => ({ repo: t.repo, ...(t.branch ? { branch: t.branch } : {}) })) }));
    // The same tree reached by two names (a repo's default branch and an app's explicit `main`) is scanned once, under the first, and
    // its result is recorded under every name: each target keeps its own findings, settled by that one scan.
    const first = new Map<string, Target>();
    targets = targets.filter((t) => {
      const sha = heads.find((h) => h.repo === t.repo && h.branch === t.branch)?.sha;
      const key = `${t.repo.toLowerCase()}@${sha ?? `branch:${t.branch ?? ""}`}`;
      const kept = first.get(key);
      if (kept) kept.also.push(t.target);
      else first.set(key, t);
      return !kept;
    });
    // The anchor, whose check also inventories the host and images, is the first target whose head could be read.
    const anchor = targets.find((t) => heads.some((h) => h.repo === t.repo && h.branch === t.branch && h.sha));
    if (anchor) anchor.anchor = true;
  } catch (e) {
    return await failed(`no scan ran: the targets could not be listed (${e instanceof Error ? e.message : String(e)})`);
  }
  await ctx.db.tx(async ({ query }) => {
    await query("select pg_advisory_xact_lock(hashtext('security.round'))");
    if (!(await due(query))) return;
    const id = Number((await query("insert into rounds default values returning id")).rows[0]?.id);
    for (const t of targets) {
      const head = heads.find((h) => h.repo === t.repo && h.branch === t.branch);
      // A target whose head cannot be read is a failed scan of it, not a round that never starts.
      await query("insert into scans (round, target, repo, sha, anchor, status, why, also) values ($1, $2, $3, $4, $5, $6, $7, $8)", [id, t.target, t.repo, head?.sha ?? "", t.anchor, head?.sha ? "queued" : "failed", head?.sha ? null : `${t.repo}: ${head?.error ?? "no head"}`, t.also]);
    }
  });
}

type Scan = { id: number; round: number; target: string; also: string[]; repo: string; sha: string; anchor: boolean; attempts: number; check_id: string | null; check_hash: string | null };
const scanOf = (r: Record<string, unknown>): Scan => ({ id: Number(r.id), round: Number(r.round), target: text(r.target), also: Array.isArray(r.also) ? r.also.map(text) : [], repo: text(r.repo), sha: text(r.sha), anchor: r.anchor === true, attempts: Number(r.attempts ?? 0), check_id: typeof r.check_id === "string" ? r.check_id : null, check_hash: typeof r.check_hash === "string" ? r.check_hash : null });
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Moves the open round on: running checks that ended are settled, one queued check starts when none runs, and a round with every check ended is owed its record. */
async function step(ctx: HostApi, round: number, position: string): Promise<CallEffect[]> {
  for (;;) {
    // Reading whether a check runs and claiming the next queued scan are one transaction under the round's lock: a second
    // pass that overlaps this one (a replayed tick beside a handler that outlived its delivery) then sees the claim.
    const state = await ctx.db.tx(async ({ query }) => {
      await query("select 1 from rounds where id = $1 for update", [round]);
      // A claim whose check never started (the worker stopped between the two) is queued again.
      await query(`update scans set status = 'queued' where round = $1 and status = 'running' and check_id is null and started_at < now() - interval '${STRANDED}'`, [round]);
      const running = (await query("select * from scans where round = $1 and status = 'running'", [round])).rows.map(scanOf);
      if (running.length) return { running, next: undefined };
      const claimed = (await query("update scans set status = 'running', started_at = now() where id = (select id from scans where round = $1 and status = 'queued' order by anchor desc, id limit 1 for update skip locked) returning *", [round])).rows[0];
      return { running, next: claimed ? scanOf(claimed) : undefined };
    });
    const running = state.running.find((s) => s.check_id);
    if (running) {
      // A check the kernel no longer holds (pruned while this module was off or behind) reads as exited with no receipt and is retried like one; any other read error is tried again next tick.
      const view = await ctx.host("checks.result", { id: running.check_id }).catch((e: unknown) => {
        if (!/no check/.test(e instanceof Error ? e.message : String(e))) throw e;
        return { state: "exited", gone: true };
      });
      const ended = isMap(view) && view.state === "exited";
      const late = (await ctx.db.query(`select 1 from scans where id = $1 and started_at < now() - interval '${RUNNING_HOURS} hours'`, [running.id])).rowCount > 0;
      if (!ended && late) await ctx.host("checks.stop", { id: running.check_id });
      if (!ended && !late) return [];
      const receipt = isMap(view) && isMap(view.receipt) ? view.receipt : undefined;
      // A fail receipt is terminal; only a missing receipt is retryable.
      if (ended && !receipt) {
        if (running.attempts < MAX_ATTEMPTS) {
          await ctx.db.query("update scans set status = 'queued', check_id = null, check_hash = null, started_at = null, why = null where id = $1 and status = 'running' and check_id = $2", [running.id, running.check_id]);
        } else {
          const why = `the check ended with no receipt after ${running.attempts} attempts${isMap(view) && view.gone ? " (the kernel no longer holds it)" : ""}`;
          await ctx.db.query("update scans set status = 'failed', why = $2 where id = $1 and status = 'running' and check_id = $3", [running.id, why, running.check_id]);
        }
        continue;
      }
      const ok = ended && receipt?.verdict === "pass";
      await ctx.db.query("update scans set status = $2, why = $3 where id = $1 and status = 'running' and check_id = $4", [running.id, ok ? "done" : "failed", ok ? null : ended ? `the check failed: ${text(receipt?.summary || "it ended without a summary").slice(0, 300)}` : `the check ran past ${RUNNING_HOURS} hours and was stopped`, running.check_id]);
      continue;
    }
    if (state.running.length) return [];
    if (!state.next) break;
    const s = state.next;
    try {
      const attempt = s.attempts + 1;
      // Attempt 1 keeps the original key so a claim stranded across an upgrade still finds the check it started; retries use the attempt number.
      const key = attempt === 1 ? `scan:${s.id}` : `scan:${s.id}:${attempt}`;
      const started = await ctx.host("checks.run", { check: s.anchor ? ANCHOR : OTHER, repo: s.repo, sha: s.sha, spec: { target: s.target }, key });
      if (!isMap(started) || typeof started.id !== "string" || typeof started.hash !== "string") throw new Error("the kernel did not start the check");
      await ctx.db.query("update scans set check_id = $2, check_hash = $3, attempts = $4 where id = $1", [s.id, started.id, started.hash, attempt]);
    } catch (e) {
      await ctx.db.query("update scans set status = 'failed', why = $2 where id = $1", [s.id, `the check could not start: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)]);
    }
    // The check just started may already have ended (its event came before the link): the loop reads it again.
  }
  // Every check has ended: the pass is owed. The settle has a bounded wait, set once and kept durably: a call that never
  // completes (refused, or a worker that stops) fails the round, so the next one can start.
  const owed = (await ctx.db.query(
    `update rounds set settle_owed_at = coalesce(settle_owed_at, now())
       where id = $1 and recorded_at is null
       returning settle_owed_at < now() - interval '${SETTLE_WAIT}' as late`,
    [round],
  )).rows[0];
  if (!owed) return [];
  if (owed.late === true) {
    await failRound(ctx, round, `failed: the round's pass was not settled within ${SETTLE_WAIT} of its last check ending`, []);
    return [];
  }
  // The tool settles it once, whoever asks first.
  return [{ position, kind: "call", connection: "security", tool: "security_record_scan", ref: `round:${round}`, args: { round } }];
}

/** `check.finished`, database only: a check this module's open round is running asks for the work pass (`security.due`); any other check is not its concern. */
export async function onCheck(input: unknown, ctx: HostApi): Promise<DueEffect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isMap) : [];
  const ended = events.flatMap((e) => (e.kind === "check.finished" && isMap(e.body) && typeof e.body.sandbox === "string" ? [{ position: String(e.position), id: e.body.sandbox }] : []));
  if (!ended.length) return [];
  const mine = (await ctx.db.query("select check_id from scans where check_id = any($1::text[]) and status = 'running'", [ended.map((e) => e.id)])).rows.map((r) => r.check_id);
  const last = ended.filter((e) => mine.includes(e.id)).pop();
  return last ? [{ position: last.position, kind: "emit", event: "security.due", body: {} }] : [];
}

/** The work pass (`security.tick` or `security.due`): starts a round when one is due, and moves the open one on. */
export async function advance(ctx: HostApi, position: string): Promise<CallEffect[]> {
  try {
    await maybeStart(ctx);
    const open = (await ctx.db.query("select id from rounds where recorded_at is null order by id limit 1")).rows[0];
    const owed = open ? await step(ctx, Number(open.id), position) : [];
    // A recorded round whose completion event was lost still owes it: retry through the same call, which appends once by its stable id.
    const retries: CallEffect[] = (await ctx.db.query("select id from rounds where scan_done_pending order by id")).rows.map((r) => ({
      position, kind: "call", connection: "security", tool: "security_record_scan", ref: `scan-done:${Number(r.id)}`, args: { round: Number(r.id) },
    }));
    return [...owed, ...retries];
  } finally {
    await reportHealthWithinPass(ctx);
  }
}

/** Reports the pass's health within the call's own room: a slow health report is cut so it never makes the scan pass
 *  miss its deadline, and the next pass tells the state again. */
async function reportHealthWithinPass(ctx: HostApi): Promise<void> {
  if (!passRoom(ctx)) return;
  try {
    await passRead(ctx, "reporting security's health", () => reportHealth(ctx));
  } catch (err) {
    if (!isPassCut(err)) console.error(`security: its health could not be reported: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type Part = Record<string, unknown>;

/** One check's pass as the kernel records it: the receipt verified against this module's recipe, that head and the result's exact bytes, then the kept file against the digest the result holds. */
async function loadPart(ctx: HostApi, s: Scan): Promise<Part> {
  if (!s.check_id || !s.check_hash) throw new Error("the check never started");
  const name = s.anchor ? ANCHOR : OTHER;
  const view = await ctx.host("checks.result", { id: s.check_id });
  const receipt = isMap(view) ? view.receipt : undefined;
  const result = isMap(view) && isMap(view.result) && typeof view.result.result === "string" ? view.result.result : undefined;
  if (!isMap(receipt)) throw new Error("the check ended with no receipt");
  if (receipt.verdict !== "pass" || result === undefined) throw new Error(`the check failed: ${text(receipt.summary).slice(0, 300)}`);
  const v = await ctx.host("checks.verify", { receipt, binding: { repo: s.repo, head: s.sha, run: name, hash: s.check_hash, result: sha256(result) }, id: s.check_id });
  if (!isMap(v) || v.ok !== true) throw new Error(`the check's receipt is refused: ${isMap(v) ? text(v.why) : "no answer"}`);
  const digest = z.object({ sha256: z.string() }).parse(JSON.parse(result)).sha256;
  const kept = z.union([z.object({ kept: z.string() }), z.object({ none: z.literal(true) })]).parse(await ctx.host("checks.kept", { id: s.check_id }));
  if ("none" in kept) throw new Error("the check kept no pass (it was over the size a pass may be)");
  if (sha256(kept.kept) !== digest) throw new Error("the check's kept pass is not the one its result names");
  const part: unknown = JSON.parse(gunzipSync(Buffer.from(kept.kept, "base64")).toString("utf8"));
  if (!isMap(part)) throw new Error("the check's pass is not an object");
  return part;
}

/** A target's entry as the same tree's other name: its findings carry that name's own id and kind. */
function renameTarget(entry: Record<string, unknown>, name: string): Record<string, unknown> {
  const findings = Array.isArray(entry.findings)
    ? entry.findings.map((f) => (isMap(f) ? { ...f, target: name, finding_id: findingId(name, text(f.package), text(f.version), text(f.vuln_id)), target_kind: kindOf(name) } : f))
    : entry.findings;
  return { ...entry, target: name, ...(findings ? { findings } : {}) };
}

/** The round's parts as one inventory: the anchor's host, images and time (else the newest other's), any anchor failure, every target once, a check that failed a target with its error. */
export function merge(parts: { scan: Pick<Scan, "target" | "anchor"> & { also?: string[] }; part?: Part; error?: string }[]): unknown {
  const stamp = (p?: Part) => (typeof p?.finishedAt === "string" ? p.finishedAt : null);
  const anchor = parts.find((p) => p.scan.anchor);
  const newest = parts.map((p) => stamp(p.part)).filter((t): t is string => t !== null).sort().pop() ?? null;
  // A tree scanned once for several names answers under each: its entry again, renamed (a finding takes its entry's name when parsed).
  const targets = parts.flatMap((p) => {
    const own = p.part && Array.isArray(p.part.targets) ? p.part.targets : [{ target: p.scan.target, error: p.error ?? "no result" }];
    return [...own, ...(p.scan.also ?? []).flatMap((name) => own.filter((t): t is Record<string, unknown> => isMap(t) && t.target === p.scan.target).map((t) => renameTarget(t, name)))];
  });
  const wires = new Map<string, unknown>();
  for (const p of parts) for (const b of Array.isArray(p.part?.zerowire) ? p.part.zerowire : []) if (isMap(b) && typeof b.guid === "string") wires.set(b.guid, b);
  const anchorError = anchor && !anchor.part ? anchor.error?.trim() || "no result" : undefined;
  return { finishedAt: stamp(anchor?.part) ?? newest, imagesComplete: anchor?.part?.imagesComplete === true, targets, zerowire: [...wires.values()], ...(anchorError ? { anchorError } : {}) };
}

async function failRound(ctx: HostApi, round: number, failure: string, notes: string[]): Promise<{ round: number; written: number; failure: string; notes: number }> {
  await ctx.db.tx(async ({ query }) => {
    if ((await query("select 1 from rounds where id = $1 and recorded_at is null for update", [round])).rowCount === 0) return;
    await writePass(query, { finishedAt: null, written: 0, failure: failure.slice(0, 500), notes });
    await query("update rounds set recorded_at = now() where id = $1", [round]);
  });
  return { round, written: 0, failure, notes: notes.length };
}

/** Appends the one `security.scan_done` a recorded round still owes, by its stable source id, then clears the marker. */
async function publishScanDone(ctx: HostApi, round: number): Promise<void> {
  const row = (await ctx.db.query("select recorded_at, scan_done_written from rounds where id = $1 and scan_done_pending", [round])).rows[0];
  if (!row) return;
  const at = row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at);
  // `append` is idempotent on (source, sourceId): a retry after a lost acknowledgement is still one event.
  await ctx.events.append({ kind: "security.scan_done", sourceId: `scan:round:${round}`, body: { resource: "scan", at, written: Number(row.scan_done_written) } });
  await ctx.db.query("update rounds set scan_done_pending = false where id = $1", [round]);
}

/** Records a round once: every check's pass verified and merged, settled against what is held, one `passes` row, and one `security.scan_done` while findings wait to be judged. */
export async function recordRound(ctx: HostApi, round: number): Promise<RoundRecord> {
  try {
    return await recordRoundOnce(ctx, round);
  } finally {
    await reportHealthWithinPass(ctx);
  }
}

type RoundRecord = { round: number; written: number; failure: string | null; notes: number } | { round: number; already: true };

async function recordRoundOnce(ctx: HostApi, round: number): Promise<RoundRecord> {
  const rows = (await ctx.db.query("select s.*, r.recorded_at from scans s join rounds r on r.id = s.round where s.round = $1 order by s.id", [round])).rows;
  if (!rows.length || rows[0]?.recorded_at) {
    await publishScanDone(ctx, round);
    return { round, already: true };
  }
  // The settle is the subscriber's step once every check has ended; a direct call mid-round must not close it early.
  if (rows.some((row) => row.status === "queued" || row.status === "running")) throw new Error(`round ${round} still has a check running`);
  const parts = [];
  for (const row of rows) {
    const scan = scanOf(row);
    if (row.status !== "done") {
      parts.push({ scan, error: text(row.why) || `the check ${text(row.status)}` });
      continue;
    }
    try {
      parts.push({ scan, part: await loadPart(ctx, scan) });
    } catch (e) {
      parts.push({ scan, error: `${e instanceof Error ? e.message : String(e)}`.slice(0, 300) });
    }
  }
  const notes = parts.flatMap((p) => (p.error ? [`${p.scan.target}: ${p.error}`] : []));
  // A round nothing came back from, or whose passes together cannot be settled, is a failed pass and the round is over: a retry would read the same.
  if (parts.every((p) => !p.part)) return failRound(ctx, round, "failed: no target scanned (every check of the round failed)", notes);
  let result: ReturnType<typeof parseResult>;
  try {
    // Each check's pass was already bounded to a pass's size; the round's whole may hold that many findings per check.
    result = parseResult(merge(parts), MAX_FINDINGS * parts.length);
  } catch (e) {
    return failRound(ctx, round, `failed: the round's passes could not be settled (${e instanceof Error ? e.message : String(e)})`, notes);
  }
  const now = new Date();
  let r: Awaited<ReturnType<typeof record>> | undefined;
  try {
    r = await ctx.db.tx(async ({ query }) => {
      if ((await query("select 1 from rounds where id = $1 and recorded_at is null for update", [round])).rowCount === 0) return undefined;
      const recorded = await record(query, result, now);
      // The triage run it wakes is worth one only while something waits to be judged, new or left by the run before.
      await query("update rounds set recorded_at = now(), scan_done_pending = $2, scan_done_written = $3 where id = $1", [round, (await waitingGroups(query)) > 0, recorded.written]);
      return recorded;
    });
  } catch (e) {
    // The write rolled back, so the round is still open: record it failed rather than leaving the scanner wedged.
    return failRound(ctx, round, `failed: the round could not be recorded (${e instanceof Error ? e.message : String(e)})`, notes);
  }
  if (!r) {
    await publishScanDone(ctx, round);
    return { round, already: true };
  }
  await publishScanDone(ctx, round);
  return { round, written: r.written, failure: r.failure, notes: r.plan.unverified.length + r.plan.skipped.length };
}
