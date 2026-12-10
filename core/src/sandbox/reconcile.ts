import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BuildResult, CheckResult, CodeSessionSpec, CONTEXT_MAX, redactTokens, SessionResult, SessionSpec, type LaunchSpec, type Limits, type RunView } from "../../launcher/protocol.ts";
import type { Engine } from "../engine/index.ts";
import { append } from "../events/index.ts";
import { SandboxId, TaskId, WorkspaceId, checkInputKey, reserveBytes } from "../kinds/index.ts";
import { claudeErrorKind } from "../models/index.ts";
import { closeEnvelope, interruptChildren, recordPlanCost, type TrueUp } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { RECORD_DAYS, resumeWait, serialPass } from "../work/index.ts";
import { agentVolume } from "./agent-run.ts";
import type { LauncherClient } from "./client.ts";
import { BUILDKIT_IMAGE } from "../../launcher/protocol.ts";
import { CheckSpec, KEPT_MAX } from "./check.ts";
import type { Pause } from "./gateway.ts";
import { BUILD_MS, BuildSpec } from "./prebuild.ts";
import { checkVerdict, desiredRun, queuedExpiryMs, sandboxStep, type Completion, type ItemOwner, type SandboxEffect, type SandboxState, type StopReason } from "./decide.ts";
import { SHA, type GitCache } from "./git.ts";
import { stallJudge, WINDOW_MS } from "./stall.ts";
import { resultHash, signReceipt, type Receipt } from "./receipts.ts";

// The one mover of sandboxes: it drives the launcher toward what each row and its work item want. Launcher hints and
// NOTIFY only wake it; the row is the record [R:core.sandbox-one-record]. One kernel holds it at a time (an advisory
// lock per pass); every row state has this as its next mover and `deadline_at` or the queue expiry as its deadline.

type ReconcileDeps = {
  launcher: LauncherClient;
  engine: Engine;
  // The box's one credential, bound to the sandbox and generation.
  mint(id: SandboxId, gen: number): string;
  // A skill's folder by id (the module host's skill index), copied read-only into the harness home.
  skillDir(ws: WorkspaceId, id: string): string | undefined;
  // Which of the product's own targets a scan covers (the owner's rule: an install scans only what it can fix): the product
  // source's owner's install scans them; every other gets those fixes by upgrading. Unset: none are covered.
  scanScope?(repo: string): Promise<{ scanProduct: boolean; productRepo: boolean }>;
  // The computer image a session or check runs (prebuilt repo images are Task 8's).
  image(): string;
  // The kernel's git cache: a check's workspace is a snapshot from it.
  git: GitCache;
  // The vault's `receipt_secret`, which signs a check's receipt (legacy's key, so receipts verify across both).
  receiptSecret(): string;
  // The live setting `computers_max` for a workspace.
  computersMax(ws: WorkspaceId): number;
  now(): Date;
  trueUp?: TrueUp;
  // Phase 7's reopen gate: no lock and no launcher call before it resolves.
  whenOpen(): Promise<void>;
  // A plan session's CLI said the owner's Claude login is no good (revoked or expired): the connection needs a reconnect,
  // unless the owner signed in again after `startedAt` (epoch ms).
  planSignedOut?(ws: WorkspaceId, startedAt: number): Promise<void>;
  // How long an agent box may show no progress before it is stopped (legacy's 35 minutes; a test shortens it).
  stallMs?: number;
};

const AgentBox = z.looseObject({ mode: z.literal("agent") });
const SESSION_LIMITS: Limits = { memoryMb: 8192, cpus: 4, pids: 4096 };
const LOCK = "select pg_try_advisory_lock(hashtext('sandbox-reconciler')) as ok";
const UNLOCK = "select pg_advisory_unlock(hashtext('sandbox-reconciler'))";
const RETAIN_BATCH = 25;
const RUN_DAYS = 14;
const PURGE_AFTER_MS = 60 * 60_000;
// One folder per pass: a launch queued behind a purge waits for one delete, never for a backlog. Two attempts let a
// failed purge skip to the next due folder without holding launches for a long run of launcher timeouts.
const PURGE_PER_PASS = 1;
const PURGE_ATTEMPTS = 2;
const PURGE_CANDIDATES = 10;
// A finished run whose folder nothing reads again ($1: removed before this, and a coding session's task closed before it).
const PURGE_DUE = `s.purged_done_at is null and s.removed_at < $1 and (
  (s.kind in ('check', 'build') and s.state = 'exited')
  or (s.kind = 'session' and s.state = 'collected' and (s.spec->>'mode' = 'agent'
    or exists (select 1 from core.tasks t where t.workspace_id = s.workspace_id and t.id = s.task_id and t.status in ('done', 'cancelled') and t.updated_at < $1))))`;
const DAY = 86_400_000;

const Row = z.object({
  workspace_id: WorkspaceId,
  id: SandboxId,
  kind: z.enum(["session", "check", "build", "claude"]),
  state: z.enum(["launching", "running", "stopping"]),
  gen: z.number(),
  relaunches: z.number(),
  stop_reason: z.enum(["deadline", "stopped", "superseded", "reassigned", "disabled", "closed", "progress"]).nullable(),
  queued_at: z.date(),
  deadline_at: z.date().nullable(),
  spec: z.unknown(),
  envelope: z.string().nullable(),
  wait: z.string().nullable(),
  task_id: TaskId.nullable(),
  volume: z.string().nullable(),
  provider: z.string().nullable(),
  item: z.enum(["open", "done", "abandoned"]).nullable(),
  assigned: z.boolean().nullable(),
  enabled: z.boolean().nullable(),
  live: z.boolean().nullable(),
});
type Row = z.infer<typeof Row>;

export function startReconciler(store: Store, d: ReconcileDeps, o: { backstopMs: number } = { backstopMs: 5000 }) {
  const started = d.now();
  // Checks whose context the launcher already holds for this generation (it answered busy while staging images).
  const contexted = new Set<string>();
  let swept = false;
  let open = false;
  let closed = false;
  const opened = d.whenOpen().then(() => {
    open = true;
  });

  async function pass() {
    if (!open || closed) return;
    const lock = await store.pool.connect();
    try {
      // Held by retention, whose release runs a pass; or by another kernel, which reconciles itself.
      if (!(await lock.query(LOCK)).rows[0]?.ok) return;
      try {
        if (!swept) {
          await sweepInterrupted();
          swept = true;
        }
        await tick();
      } finally {
        await lock.query(UNLOCK).catch(() => undefined);
      }
    } finally {
      lock.release();
    }
  }

  // A kernel that died mid-stream left its children reserved; a live session's envelope stays open for its next call.
  async function sweepInterrupted() {
    const { rows } = await store.pool.query(
      `select distinct s.workspace_id, s.envelope::text as envelope from core.sandboxes s join core.spend c on c.workspace_id = s.workspace_id and c.parent_id = s.envelope
       where s.state in ('launching', 'running', 'stopping') and c.status = 'reserved' and c.at < $1`,
      [started],
    );
    for (const r of rows) {
      await store.tx((tx) => interruptChildren(tx, { ws: WorkspaceId.parse(r.workspace_id), id: z.string().parse(r.envelope) }, { before: started, ...(d.trueUp ? { trueUp: d.trueUp } : {}) }));
    }
  }

  // The live rows with their work item's state; `skip` leaves out rows a pass already has, `only` keeps one state.
  async function liveRows(skip: string[] = [], only?: Row["state"]): Promise<Row[]> {
    const { rows } = await store.pool.query(
      `select s.workspace_id, s.id, s.kind, s.state, s.gen, s.relaunches, s.stop_reason, s.queued_at, s.deadline_at, s.spec, s.envelope::text as envelope,
              s.wait, s.task_id, s.volume, s.provider,
              case when t.status in ('done', 'cancelled') then 'done' else wi.state end as item,
              t.assignee_agent_id = wi.agent_id as assigned, g.enabled, (p.live_run is not null) as live
       from core.sandboxes s
       left join core.work_items wi on wi.workspace_id = s.workspace_id and wi.id = s.work_item
       left join core.tasks t on t.workspace_id = wi.workspace_id and t.id = wi.task_id
       left join core.agents g on g.workspace_id = wi.workspace_id and g.id = wi.agent_id
       left join core.pending p on p.workspace_id = wi.workspace_id and p.agent_id = wi.agent_id and p.task_id = wi.task_id and p.item = wi.id
       where s.state = coalesce($2, s.state) and s.state in ('launching', 'running', 'stopping') and s.id <> all($1::text[])
       order by (s.state = 'launching') desc, s.queued_at, s.id`,
      [skip, only ?? null],
    );
    return rows.map((r) => Row.parse(r));
  }

  async function tick() {
    const live = await liveRows();
    const runs = new Map((await d.launcher.runs()).map((v) => [v.id, v]));
    // Running computers per workspace: rows the launcher has a container for, whatever their kind.
    const busy = new Map<string, number>();
    // A row whose launch the launcher is still staging (images, a base) holds a computer too.
    for (const r of live) if (runs.get(r.id)?.state === "running" || [...contexted].some((k) => k.startsWith(`${r.id}:`))) busy.set(r.workspace_id, (busy.get(r.workspace_id) ?? 0) + 1);
    const alive = new Set(live.map((r) => `${r.id}:${r.gen}`));
    for (const k of judges.keys()) if (!alive.has(k)) judges.delete(k);
    const handle = async (r: Row) => {
      try {
        await watch(r, runs.get(r.id));
      } catch (e) {
        console.error(`sandbox: ${r.id}'s progress could not be read`, e);
      }
      try {
        await one(r, runs.get(r.id), busy);
      } catch (e) {
        console.error(`sandbox: ${r.id} could not be reconciled`, e);
      }
    };
    // A box committed while the pass runs is reached at once, not after the pass: launching rows go first, and a launching row
    // that was not in this pass's read is handled before the next of the rest.
    const seen = live.map((r) => r.id);
    for (const r of live) {
      if (r.state !== "launching") {
        const fresh = await liveRows(seen, "launching");
        seen.push(...fresh.map((f) => f.id));
        for (const f of fresh) await handle(f);
      }
      await handle(r);
    }
    await removeFinished();
  }

  // An agent box that shows no progress (stall.ts, legacy's dispatch judge) is stopped: the row's stop reason says so and keeps the
  // reason's words for the notice its task gets. An earlier stop (the owner's, a reassignment) stands, and a restart judges afresh.
  const judges = new Map<string, { judge: ReturnType<typeof stallJudge>; after: number }>();
  async function watch(r: Row, view: RunView | undefined) {
    if (r.kind !== "session" || r.state !== "running" || r.stop_reason || view?.state !== "running" || !AgentBox.safeParse(r.spec).success) return;
    const key = `${r.id}:${r.gen}`;
    const now = d.now().getTime();
    const had = judges.get(key) ?? { judge: stallJudge({ start: now, windowMs: d.stallMs ?? WINDOW_MS }), after: 0 };
    judges.set(key, had);
    const got = await d.launcher.progress(r.id, had.after);
    had.after = got.next;
    had.judge.add(got.lines.filter((l) => l.step).map((l) => ({ at: l.at, text: l.line })));
    const why = had.judge.check(now);
    if (!why) return;
    const stopped = await store.pool.query(
      `update core.sandboxes set stop_reason = 'progress', run_state = coalesce(run_state, '{}'::jsonb) || jsonb_build_object('stalled', $3::text), updated_at = now()
       where workspace_id = $1 and id = $2 and gen = $4 and state = 'running' and stop_reason is null`,
      [r.workspace_id, r.id, why.slice(0, 500), r.gen],
    );
    if (!stopped.rowCount) return;
    r.stop_reason = "progress";
    console.error(`sandbox: ${r.id} stopped for lack of progress: ${why}`);
  }

  async function one(r: Row, view: RunView | undefined, busy: Map<string, number>) {
    const now = d.now();
    const owner: ItemOwner | null = r.kind === "session" && r.item ? { item: r.item, live: r.live === true, assigned: r.assigned === true, enabled: r.enabled === true } : null;
    let s: SandboxState = { kind: r.kind, state: r.state, gen: r.gen, relaunches: r.relaunches, stopReason: r.stop_reason, queuedAt: r.queued_at, deadlineAt: r.deadline_at };
    const effects: SandboxEffect[] = [];
    const apply = (e: Parameters<typeof sandboxStep>[1]) => {
      const out = sandboxStep(s, e);
      s = out.state;
      effects.push(...out.effects);
    };
    const want = desiredRun({ kind: r.kind, stopReason: r.stop_reason, deadlineAt: r.deadline_at }, owner, now);
    apply({ kind: "desired", run: want.run, why: want.why });
    // A finished or vanished run is read once for its result and latest checkpoint.
    // A session launching with no container may have run and been removed by Docker: its generation's result is read too.
    const ended = view ? view.gen === s.gen && view.state !== "running" : s.state !== "launching" || r.kind === "session";
    const read = ended ? await d.launcher.result(r.id, r.kind === "session" ? s.gen : undefined) : undefined;
    apply({ kind: "observed", view, result: completion(r.kind, read?.result), checkpoint: read?.checkpoint?.n ?? null });
    if (s.state === "launching" && !view && now.getTime() - r.queued_at.getTime() > queuedExpiryMs) apply({ kind: "queued_expired" });

    const exit = effects.find((e) => e.kind === "exited");
    if (exit?.kind === "exited") return exited(r, kept(r, exit.result), s.stopReason);
    const relaunch = effects.find((e) => e.kind === "relaunch");
    const checkpoint = read?.checkpoint?.n ?? null;
    const moved = await store.tx(async (tx) => {
      // An agent run keeps no checkpoint (its volume is its state): its relaunch starts from the same spec.
      const parsed = relaunch && r.kind === "session" ? SessionSpec.parse(r.spec) : undefined;
      // A code session's replacement resumes from its checkpoint; an agent's resumes the thread its volume holds, which a `fresh` spec
      // would forget (`fresh` itself stays: it marks where the thread began).
      const spec = parsed?.mode === "agent" ? { ...parsed, replaced: true } : parsed && checkpoint !== null ? { ...parsed, resumeFrom: { sandbox: r.id, checkpoint } } : undefined;
      const u = await tx.query(
        `update core.sandboxes set state = $4, gen = $5, relaunches = $6, stop_reason = $7, updated_at = now(),
           started_at = case when $4 = 'running' then coalesce(started_at, now()) else started_at end,
           queued_at = case when $8 then now() else queued_at end, spec = coalesce($9::jsonb, spec),
           -- A provider pause the replaced generation met is its own: the replacement's end says whether it met one too.
           run_state = case when $8 then run_state - 'paused' else run_state end
         where workspace_id = $1 and id = $2 and gen = $3 and state = $10 and stop_reason is not distinct from $11`,
        [r.workspace_id, r.id, r.gen, s.state, s.gen, s.relaunches, s.stopReason, Boolean(relaunch), spec ? JSON.stringify(spec) : null, r.state, r.stop_reason],
      );
      // A stop or another change landed since the row was read: its effects are stale, and the next pass decides again.
      if (!u.rowCount) return false;
      for (const e of effects) if (e.kind === "event") await event(tx, r, e.event, { gen: s.gen });
      return true;
    });
    if (!moved) return;
    for (const e of effects) {
      if (e.kind === "stop") await d.launcher.stop(r.id, e.gen, "stop");
      if (e.kind === "ensure" || e.kind === "relaunch") {
        // A box waits for a computer, a relaunch too (its last one is gone); it stays launching until one frees.
        // A run already staging holds its computer (counted above) and goes on to start on it.
        const held = contexted.has(`${r.id}:${e.gen}`);
        if (!held && (busy.get(r.workspace_id) ?? 0) >= d.computersMax(r.workspace_id)) continue;
        const out = await ensure(r, e.gen);
        if (!held && (out === true || (out === false && contexted.has(`${r.id}:${e.gen}`)))) busy.set(r.workspace_id, (busy.get(r.workspace_id) ?? 0) + 1);
      }
    }
  }

  // The context first (skills; a checkpoint is copied by the launcher from the session it resumes), then the run.
  async function ensure(r: Row, gen: number): Promise<boolean | "refused"> {
    if (r.kind === "check") return ensureCheck(r, gen);
    if (r.kind === "build") return ensureBuild(r, gen);
    if (r.kind !== "session") return false;
    const { rows } = await store.pool.query("select spec, image from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3", [r.workspace_id, r.id, gen]);
    if (!rows[0]) return false;
    const spec = SessionSpec.parse(rows[0].spec);
    // The plan login never goes to a box whose task was marked as holding outside code since this session was admitted (a
    // relaunch included): it ends instead.
    if (spec.plan && r.task_id && (await store.pool.query("select 1 from core.code_untrusted where workspace_id = $1 and task_id = $2", [r.workspace_id, r.task_id])).rowCount) {
      await exited({ ...r, gen }, { exit: "lost", why: "untrusted", checkpoint: null }, r.stop_reason);
      return "refused";
    }
    // The repo image chosen at launch, else the computer image.
    const image = z.string().nullable().parse(rows[0].image) ?? d.image();
    const untrusted = r.task_id && (await store.pool.query("select 1 from core.code_untrusted where workspace_id = $1 and task_id = $2", [r.workspace_id, r.task_id])).rowCount;
    await d.launcher.context(r.id, await contextTar(spec.skills, (id) => d.skillDir(r.workspace_id, id)));
    const launch: LaunchSpec = {
      kind: "session", image, token: d.mint(r.id, gen), limits: SESSION_LIMITS, deadlineAt: spec.deadlineAt, sessionJson: spec,
      ...(r.volume ? { volume: r.volume } : {}), ...(spec.plan || untrusted ? { ownCache: true as const } : {}),
    };
    const out = await d.launcher.put(r.id, { gen, spec: launch });
    // A repo image Docker no longer has: the session starts on the computer image, and the stale image row goes (the next
    // prebuild pass builds its key again).
    if ("refused" in out && out.refused.startsWith("no_image") && image !== d.image()) {
      await store.tx(async (tx) => {
        await tx.query("update core.sandboxes set image = null where workspace_id = $1 and id = $2", [r.workspace_id, r.id]);
        await tx.query("delete from core.repo_images where workspace_id = $1 and image = $2", [r.workspace_id, image]);
      });
      return false;
    }
    return settleLaunch(r, gen, out);
  }

  async function launch_(r: Row, gen: number, launch: LaunchSpec): Promise<boolean | "refused"> {
    return settleLaunch(r, gen, await d.launcher.put(r.id, { gen, spec: launch }));
  }

  async function settleLaunch(r: Row, gen: number, out: Awaited<ReturnType<LauncherClient["put"]>>): Promise<boolean | "refused"> {
    if ("busy" in out) return false;
    if ("refused" in out) {
      console.error(`sandbox: the launcher refused ${r.id}: ${out.refused}`);
      // A plan session with no Claude sign-in says so; any other refusal is a computer that couldn't start.
      const signedOut = out.refused.startsWith("refused: claude_signed_out");
      await exited({ ...r, gen }, { exit: "lost", why: signedOut ? "claude_signed_out" : "no_computer", checkpoint: null }, r.stop_reason);
      if (signedOut) await d.planSignedOut?.(r.workspace_id, r.queued_at.getTime()).catch((e: unknown) => console.error("sandbox: recording the Claude sign-out failed", e instanceof Error ? e.message : e));
      return "refused";
    }
    return true;
  }

  // A check's context is `ws/`, the snapshot (links left out), and `judge/`, the recipe's folder pinned when it was asked
  // for; then the run. While the launcher answers busy (staging images), the context it already holds is not sent again.
  async function ensureCheck(r: Row, gen: number): Promise<boolean | "refused"> {
    const spec = CheckSpec.parse(r.spec);
    const key = `${r.id}:${gen}`;
    const { rows } = await store.pool.query("select judge from core.sandboxes where workspace_id = $1 and id = $2", [r.workspace_id, r.id]);
    const judge = z.instanceof(Buffer).nullable().parse(rows[0]?.judge ?? null);
    if (!contexted.has(key)) {
      let tar: { file: string; done(): void };
      try {
        tar = await checkContext(d.git, spec, judge, async (sha) => {
          const { rows } = await store.pool.query("select bytes from core.staged_files where workspace_id = $1 and module = $2 and key = $3", [r.workspace_id, spec.module, checkInputKey(sha)]);
          return rows[0] ? z.instanceof(Buffer).parse(rows[0].bytes) : undefined;
        });
      } catch (e) {
        // No snapshot, no run: lost with no receipt, as legacy; asking again runs it again.
        console.error(`sandbox: check ${r.id} has no snapshot`, e);
        await exited({ ...r, gen }, { exit: "lost", why: "no_snapshot", checkpoint: null }, r.stop_reason);
        return "refused";
      }
      try {
        await d.launcher.context(r.id, Bun.file(tar.file));
      } finally {
        tar.done();
      }
      contexted.add(key);
    }
    const { command, timeoutMs, readOnly, images, model, cwdFrom } = spec.recipe;
    const cwd = cwdFrom === undefined ? undefined : spec.spec[cwdFrom];
    // A scope that cannot be known yet (the Maintainer's setting unreadable) is no scope: the check stays launching and asks again.
    let scope: Awaited<ReturnType<NonNullable<ReconcileDeps["scanScope"]>>> | undefined;
    try {
      scope = images ? await d.scanScope?.(spec.repo) : undefined;
    } catch (e) {
      console.error(`sandbox: check ${r.id}'s scan scope is not known yet`, e instanceof Error ? e.message : e);
      return false;
    }
    const out = await launch_(r, gen, {
      kind: "check", image: d.image(), command, timeoutMs, readOnly, repo: spec.repo, head: spec.sha,
      ...(judge ? { judge: "judge" } : {}), ...(images ? { images } : {}), ...(scope?.scanProduct ? { scanProduct: true as const } : {}), ...(scope?.productRepo ? { productRepo: true as const } : {}), ...(model ? { token: d.mint(r.id, gen) } : {}), ...(cwd && cwd !== "." ? { cwd } : {}),
    });
    if (out !== false) contexted.delete(key);
    return out;
  }

  // A build's context is the repo's bundle and the generated Dockerfile; the launcher lays the base beside it.
  async function ensureBuild(r: Row, gen: number): Promise<boolean | "refused"> {
    const spec = BuildSpec.parse(r.spec);
    const key = `${r.id}:${gen}`;
    if (!contexted.has(key)) {
      // The recorded head travels under its own ref too, in case the branch moved past it since.
      const bundle = await d.git.bundle(spec.repo, ["HEAD"], { extra: [spec.head] });
      const root = mkdtempSync(join(tmpdir(), "ahq-bld-"));
      try {
        cpSync(bundle.file, join(root, "repo.bundle"));
        writeFileSync(join(root, "Dockerfile"), spec.dockerfile);
        await run(["tar", "-cf", join(root, "..", `${r.id}.tar`), "-C", root, "repo.bundle", "Dockerfile"]);
        await d.launcher.context(r.id, Bun.file(join(root, "..", `${r.id}.tar`)));
      } finally {
        bundle.done();
        rmSync(root, { recursive: true, force: true });
        rmSync(join(root, "..", `${r.id}.tar`), { force: true });
      }
      contexted.add(key);
    }
    const out = await launch_(r, gen, { kind: "build", builder: BUILDKIT_IMAGE, tag: spec.tag, timeoutMs: BUILD_MS, base: spec.base });
    if (out !== false) contexted.delete(key);
    return out;
  }

  // The exit transaction: the result, the spend settled and the waiting step resumed, all at once. A check that ran gets
  // its receipt here, signed from the locked row's own spec and the launcher's record, never from what the box said.
  async function exited(r: Row, result: Completion, why: StopReason) {
    const moved = await store.tx(async (tx) => {
      const locked = await tx.query(
        "select stop_reason from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3 and state in ('launching', 'running', 'stopping') for update",
        [r.workspace_id, r.id, r.gen],
      );
      if (!locked.rowCount) return false;
      // A stop that committed first, or one this pass applied, leaves no receipt.
      const stopped = z.string().nullable().parse(locked.rows[0]?.stop_reason) ?? why;
      const receipt = r.kind === "check" && !stopped ? receiptOf(r, result) : undefined;
      const u = await tx.query(
        `update core.sandboxes set state = 'exited', result = $4, ended_at = now(), stop_reason = coalesce(stop_reason, $5), updated_at = now(), receipt = $6
         where workspace_id = $1 and id = $2 and gen = $3 returning wait`,
        [r.workspace_id, r.id, r.gen, r.kind === "session" ? redactTokens(JSON.stringify(result)) : JSON.stringify(result), why, receipt ? JSON.stringify(receipt) : null],
      );
      const plan = r.kind === "session" && r.provider === "claude" ? SessionResult.safeParse(result).data : undefined;
      // An agent run that met the plan's limit or a lost sign-in waits it out, as a gateway refusal pauses a Codex run (its run state).
      const pause = plan?.exit === "harness_failed" && plan.harnessError && SessionSpec.safeParse(r.spec).data?.mode === "agent" ? planPause(redactTokens(plan.harnessError), plan.resetAt) : undefined;
      if (pause) await tx.query("update core.sandboxes set run_state = coalesce(run_state, '{}'::jsonb) || jsonb_build_object('paused', $4::jsonb) where workspace_id = $1 and id = $2 and gen = $3", [r.workspace_id, r.id, r.gen, JSON.stringify(pause)]);
      if (r.envelope && plan?.costUsd) await recordPlanCost(tx, { ws: r.workspace_id, id: r.envelope }, planCost(r, plan.costUsd, plan.resumed !== false), SessionSpec.safeParse(r.spec).data?.model ?? "claude");
      if (r.envelope) await closeEnvelope(tx, { ws: r.workspace_id, id: r.envelope }, d.trueUp ? { trueUp: d.trueUp } : {});
      if (r.kind === "build") {
        // The repo image is ready only when the launcher loaded and tagged it; anything else is failed, with why.
        const built = BuildResult.safeParse(result);
        const tag = built.success ? built.data.tag : null;
        const why = built.success ? built.data.log.slice(-4000) : "";
        if (!built.success) await tx.query("delete from core.repo_images where workspace_id = $1 and build_id = $2 and state = 'building'", [r.workspace_id, r.id]);
        else await tx.query(
          `update core.repo_images set state = $3, image = $4, built_at = case when $4::text is null then null else now() end, why = case when $4::text is null then $5 end
           where workspace_id = $1 and build_id = $2 and state = 'building'`,
          [r.workspace_id, r.id, tag ? "ready" : "failed", tag, why],
        );
      }
      const verdict = r.kind === "check" ? { verdict: receipt?.verdict ?? "error" } : {};
      await event(tx, r, r.kind === "check" ? "check.finished" : r.kind === "build" ? "build.finished" : "sandbox.exited", { gen: r.gen, ...verdict });
      // The wait as it stands now: collect may have moved it to its late wait in the meantime.
      const wait = z.string().nullable().parse(u.rows[0]?.wait);
      if (r.kind === "session" && wait) await resumeWait({ tx, ws: r.workspace_id, engine: d.engine }, wait, { exited: true });
      return true;
    });
    // Claude Code's own error text for a refused login (models' `claudeErrorKind`), on a plan session.
    const ended = SessionResult.safeParse(result).data;
    const error = ended?.exit === "harness_failed" ? ended.harnessError : undefined;
    if (moved && r.kind === "session" && r.provider === "claude" && error && claudeErrorKind(error) === "auth") {
      await d.planSignedOut?.(r.workspace_id, r.queued_at.getTime()).catch((e: unknown) => console.error("sandbox: recording the Claude sign-out failed", e instanceof Error ? e.message : e));
    }
  }

  // What a plan run cost beyond what was already billed: Claude Code reports a resumed conversation's running total, so what
  // its continuation's spec says was billed before comes off (a relaunch keeps the spec), unless the run began a new
  // conversation after all (`resumed`); a box can't claim past its budget.
  function planCost(r: Row, total: number, resumed: boolean): number {
    const plan = SessionSpec.safeParse(r.spec).data?.plan;
    return Math.min(Math.max(0, total - (resumed ? (plan?.billedUsd ?? 0) : 0)), plan?.budgetUsd ?? 0);
  }

  // Only a run the launcher saw end has a receipt; a lost run, or one the kernel stopped before it ended, has none (a fail
  // receipt would brand the head).
  function receiptOf(r: Row, result: Completion): Receipt | undefined {
    const done = CheckResult.safeParse(result);
    if (!done.success) return undefined;
    const spec = CheckSpec.parse(r.spec);
    const v = checkVerdict(done.data, spec.run, spec.recipe.timeoutMs);
    const text = done.data.result;
    const secret = d.receiptSecret();
    // An install with no receipt key signs nothing: the check ends with its record and no receipt, said loudly.
    if (!secret) {
      console.error(`sandbox: check ${r.id} ended with no receipt: the vault has no receipt_secret`);
      return undefined;
    }
    return signReceipt(secret, {
      check: r.id, repo: spec.repo, head: spec.sha, run: spec.run, judge: spec.judge, policy: spec.policy, hash: spec.recipe.hash,
      verdict: v.verdict, ran: v.ran, summary: Array.from(v.summary).slice(0, 12_000).join(""), at: d.now().toISOString(), ...(text === null ? {} : { result: resultHash(text) }),
    });
  }

  async function event(tx: Tx, r: Row, kind: string, body: Record<string, unknown>) {
    await append(tx, r.workspace_id, { source: "core", sourceId: `${kind}:${r.id}:${String(body["gen"] ?? "")}`, kind, actor: { kind: "system" }, ...(r.task_id ? { taskId: r.task_id } : {}), body: { sandbox: r.id, ...body } });
  }

  // A finished run's containers go at once (collect reads only its row and folder). Its folder goes an hour after that
  // (PURGE_AFTER_MS), one per pass so a launch never waits behind a backlog, once nothing reads it again: a check or build
  // (the kernel read its result when it exited; a check's kept file is stored on its row first, where `checks.kept` finds
  // it), an agent's collected run (its publish reads the uploaded branch and its next run the volume, never the folder), and
  // a coding session's once its task closed (push and `continue` read its checkpoint until then; a later `continue` is refused).
  async function removeFinished() {
    const { rows } = await store.pool.query("select workspace_id, id, gen from core.sandboxes where state in ('exited', 'collected') and removed_at is null limit 50");
    for (const r of rows) {
      try {
        await d.launcher.stop(z.string().parse(r.id), z.number().parse(r.gen), "remove");
        await store.pool.query("update core.sandboxes set removed_at = now() where workspace_id = $1 and id = $2", [r.workspace_id, r.id]);
      } catch (e) {
        console.error(`sandbox: ${String(r.id)}'s containers could not be removed`, e);
      }
    }
    const cutoff = new Date(d.now().getTime() - PURGE_AFTER_MS);
    const done = await store.pool.query(`select s.workspace_id, s.id, s.gen, s.purged_at, s.receipt is not null as served from core.sandboxes s where ${PURGE_DUE} order by s.removed_at, s.id limit ${PURGE_CANDIDATES}`, [cutoff]);
    let purged = 0, attempts = 0;
    for (const r of done.rows) {
      if (purged >= PURGE_PER_PASS || attempts >= PURGE_ATTEMPTS) break;
      const id = z.string().parse(r.id);
      const claimedNow = r.purged_at === null;
      try {
        // Only a check with a receipt has its kept file served (`checks.kept`).
        const kept = r.served === true ? await d.launcher.file(id, "keep", KEPT_MAX) : undefined;
        if (kept) await store.pool.query("update core.sandboxes set kept = $3 where workspace_id = $1 and id = $2", [r.workspace_id, id, Buffer.from(kept)]);
        // Claimed first (still due: a task reopened since is no longer due, and a `continue` after the claim is refused), so
        // a restart mid-purge leaves the claim and the next pass retries the delete.
        const marked = await store.pool.query(`update core.sandboxes s set purged_at = coalesce(s.purged_at, now()) where s.workspace_id = $2 and s.id = $3 and ${PURGE_DUE}`, [cutoff, r.workspace_id, id]);
        if (!marked.rowCount) continue;
        attempts++;
        await d.launcher.stop(id, z.number().parse(r.gen), "purge").catch(async (e: unknown) => {
          // A claim this pass made goes with the failed delete; one left by an interrupted earlier pass stands for its retry.
          if (claimedNow) await store.pool.query("update core.sandboxes set purged_at = null where workspace_id = $1 and id = $2", [r.workspace_id, id]);
          throw e;
        });
        await store.pool.query("update core.sandboxes set purged_done_at = now() where workspace_id = $1 and id = $2", [r.workspace_id, id]);
        purged++;
      } catch (e) {
        console.error(`sandbox: ${id}'s run folder could not be purged`, e);
      }
    }
  }

  // Retention under the same gate and lock as every other launcher call.
  let sweeping: Promise<void> | undefined;
  let trimming: Promise<void> | undefined;
  let cappedAt = 0;
  async function retain() {
    if (!open || closed) return;
    const lock = await store.pool.connect();
    try {
      if (!(await lock.query(LOCK)).rows[0]?.ok) return;
      try {
        // A bounded batch per hold of the lock, so a backlog never keeps stops and launches waiting.
        await sandboxRetention(store, d.launcher, d.now(), RETAIN_BATCH);
        await reclaimVolumes(store, d.launcher, d.now(), RETAIN_BATCH);
      } finally {
        await lock.query(UNLOCK).catch(() => undefined);
        // A pass that found the lock held while retention ran did nothing: this one takes what it skipped.
        loop.kick();
      }
    } finally {
      lock.release();
    }
    // Apart from the launcher lock too: a trim holds its volume's lock for a whole container run, and other volumes' stops and launches must not wait on it.
    if (!trimming) {
      trimming = trimClosedVolumes(store, d.launcher, d.image(), d.now())
        .then(async () => {
          const at = d.now().getTime();
          // A cap a live session put off stays due: the next pass asks again, and only one that ran spends the hour.
          if (at - cappedAt < CAP_EVERY_MS) return;
          if (await capPackageCache(store, d.launcher, d.image())) cappedAt = at;
        })
        .catch((e: unknown) => console.error("sandbox: volumes could not be trimmed", e))
        .finally(() => (trimming = undefined));
    }
    // Apart from the pass and the launcher lock: a repo's git queue may be slow, and nothing waits on it. One sweep at a time.
    if (!sweeping) {
      sweeping = sweepStaged(store, d.git)
        .catch((e: unknown) => console.error("sandbox: staged branches could not be swept", e))
        .finally(() => (sweeping = undefined));
    }
  }

  const loop = serialPass("sandbox", pass, o.backstopMs);
  const listening = store.listen("sandbox", { notify: () => loop.kick(), reconnected: () => loop.kick() });
  void opened.then(() => loop.kick());
  return {
    wake: () => loop.kick(),
    retain,
    pass: async () => {
      await opened;
      await loop.run();
    },
    async close() {
      closed = true;
      await (await listening).close();
      await loop.close();
      await sweeping;
    },
  };
}

// Retention (E7): a terminal work item's session rows go with its metadata (62 days), check and build rows after 14 days
// (their folders went when they finished), and the launcher purges any run folder left first.
export async function sandboxRetention(store: Store, launcher: LauncherClient, now: Date, batch = 500): Promise<void> {
  const { rows } = await store.pool.query(
    `select s.workspace_id, s.id, s.gen from core.sandboxes s left join core.work_items wi on wi.workspace_id = s.workspace_id and wi.id = s.work_item
     where s.state in ('exited', 'collected') and s.volume is null and (
       (s.kind = 'session' and wi.state in ('done', 'abandoned') and wi.ended_at < $1 and s.ended_at < $1)
       or (s.kind in ('check', 'build') and s.ended_at < $2))
     limit $3`,
    [new Date(now.getTime() - RECORD_DAYS * DAY), new Date(now.getTime() - RUN_DAYS * DAY), batch],
  );
  for (const r of rows) {
    await launcher.stop(z.string().parse(r.id), z.number().parse(r.gen), "purge");
    await store.pool.query("delete from core.sandboxes where workspace_id = $1 and id = $2", [r.workspace_id, r.id]);
  }
}

// Agent volumes (legacy's engine homes, workspaces.ts): a task's volume goes 1 day after its task closed with no run started
// since, or after 3 idle days (its last box's end) whatever the task's state. Never while any of its boxes is launching,
// running or stopping: each is checked again under the volume's lock, which a launch on the volume takes too. The rows
// then lose their `volume`, so the task's next run starts a fresh thread (agent-run.ts threadOf).
// A `ws-<12 hex>` volume Docker has that no row names is an orphan (its rows went before it): it goes by the same closed-task
// day, once no open task's computed volume claims it. It is inventoried from the launcher, the only service with Docker's socket.
// Under disk pressure those days no longer wait: with less than the updater's reserve free (kinds reserveBytes), volumes go
// at once, closed tasks first then the longest idle, until half the reserve more is free (so the pass does not run again
// for the next few volumes), without the batch limit. Where there is room the days stand. The disk is the launcher's state
// folder's, the one the updater measures.
const VOLUME_IDLE_DAYS = 3;
const VOLUME_CLOSED_DAYS = 1;
const LIVE = "('launching', 'running', 'stopping')";
const WORKSPACE_VOLUME = /^ws-[0-9a-f]{12}$/;
type VolumeTask = { workspace_id: string; id: string; status: string; updated_at: Date };
const taskRow = (r: Record<string, unknown>): VolumeTask => ({
  workspace_id: z.string().parse(r.workspace_id),
  id: z.string().parse(r.id),
  status: z.string().parse(r.status),
  updated_at: z.date().parse(r.updated_at),
});
// Every agent a workspace has: agents are not deleted, so a task's earlier engineer is still here after both its sandbox row
// and (for a run before `core.volume_claims`) its claim are gone. Read once per pass, keyed by workspace.
const agentRoster = async (db: Pick<Tx, "query">): Promise<Map<string, string[]>> => {
  const roster = new Map<string, string[]>();
  for (const r of (await db.query("select workspace_id, id from core.agents")).rows) {
    const workspace_id = z.string().parse(r.workspace_id);
    roster.set(workspace_id, [...(roster.get(workspace_id) ?? []), z.string().parse(r.id)]);
  }
  return roster;
};
// The tasks whose computed volume each `ws-<12 hex>` name could be, over the agents a task runs as: its assignee, and (for a
// standing chat) its chat agent, every agent it ran as before a reassignment (its sandbox rows and claims, which outlive the
// rows), and — for a run older than both — every agent in its workspace (the roster). A task's status and last change let an
// open task keep its volume, and a just-closed one keep it through its closed day; the row is locked under the volume's lock,
// as the rowed path locks it.
const taskVolumes = async (db: Pick<Tx, "query">, since: Date, roster: Map<string, string[]>): Promise<Map<string, VolumeTask[]>> => {
  const volumes = new Map<string, VolumeTask[]>();
  const add = (name: string, task: VolumeTask) => {
    const list = volumes.get(name) ?? [];
    if (!list.some((t) => t.workspace_id === task.workspace_id && t.id === task.id)) list.push(task);
    volumes.set(name, list);
  };
  const { rows } = await db.query("select workspace_id, id, status, updated_at, assignee_agent_id, chat_agent from core.tasks");
  const tasks = new Map<string, VolumeTask>();
  for (const r of rows) {
    const task = taskRow(r);
    tasks.set(`${task.workspace_id}:${task.id}`, task);
    const agents = new Set([r.assignee_agent_id, r.chat_agent].filter((a): a is string => typeof a === "string"));
    // An open task, and one closed inside the closed day, keeps a volume either of its own agents made: its row and its claim
    // can both be gone, so every name the workspace could have given it is computed.
    if (task.status !== "done" && task.status !== "cancelled" || task.updated_at >= since)
      for (const agent of roster.get(task.workspace_id) ?? []) agents.add(agent);
    for (const agent of agents) add(agentVolume(task.workspace_id, agent, task.id), task);
  }
  // An open task's earlier engineer keeps its volume after a reassignment, and a task closed inside the closed day keeps the
  // volumes its runs used; a sandbox row names the agent a run was.
  const ran = await db.query(
    `select distinct s.workspace_id, s.task_id, s.agent_id from core.sandboxes s join core.tasks t on t.workspace_id = s.workspace_id and t.id = s.task_id
     where s.task_id is not null and s.agent_id is not null and (t.status not in ('done', 'cancelled') or t.updated_at >= $1)`,
    [since],
  );
  for (const r of ran.rows) {
    const task = tasks.get(`${z.string().parse(r.workspace_id)}:${z.string().parse(r.task_id)}`);
    if (task) add(agentVolume(task.workspace_id, z.string().parse(r.agent_id), task.id), task);
  }
  // A launch's claim is the ownership that survives retention purging the box's rows.
  const claimed = await db.query(
    `select t.workspace_id, t.id, t.status, t.updated_at, c.volume from core.volume_claims c
       join core.tasks t on t.workspace_id = c.workspace_id and t.id = c.task_id`,
  );
  for (const r of claimed.rows) {
    const task = tasks.get(`${z.string().parse(r.workspace_id)}:${z.string().parse(r.id)}`);
    if (task) add(z.string().parse(r.volume), task);
  }
  return volumes;
};
// The tasks that own a name, read under its volume lock: its claims, and the tasks whose assignment or status moved since the
// pass read its inventory (a reassignment between that read and this lock). A moved task is open or closed inside the closed
// day, so every agent in its workspace can own the name.
const ownersOf = async (db: Pick<Tx, "query">, name: string, since: Date, roster: Map<string, string[]>): Promise<VolumeTask[]> => {
  const found = new Map<string, VolumeTask>();
  const add = (task: VolumeTask) => found.set(`${task.workspace_id}:${task.id}`, task);
  const claimed = await db.query(
    `select t.workspace_id, t.id, t.status, t.updated_at from core.volume_claims c
       join core.tasks t on t.workspace_id = c.workspace_id and t.id = c.task_id where c.volume = $1`,
    [name],
  );
  for (const r of claimed.rows) add(taskRow(r));
  const moved = await db.query("select workspace_id, id, status, updated_at, assignee_agent_id, chat_agent from core.tasks where updated_at >= $1", [since]);
  for (const r of moved.rows) {
    const task = taskRow(r);
    const agents = new Set([r.assignee_agent_id, r.chat_agent].filter((a): a is string => typeof a === "string"));
    for (const agent of roster.get(task.workspace_id) ?? []) agents.add(agent);
    for (const agent of agents) if (agentVolume(task.workspace_id, agent, task.id) === name) add(task);
  }
  return [...found.values()];
};
export async function reclaimVolumes(store: Store, launcher: LauncherClient, now: Date, batch = 500): Promise<void> {
  type Ages = { idleDays: number; closedDays: number };
  const cutoff = (days: number) => new Date(now.getTime() - days * DAY);
  // The volumes no box uses whose idle or closed time has passed, closed tasks first and then the longest idle: asked for the
  // batch, and again for one volume under its lock.
  const due = (db: Pick<Tx, "query">, ages: Ages, volume?: string, limit: number | null = batch) =>
    db.query(
      `select v.workspace_id, v.volume, v.task_id from (
         select workspace_id, volume, task_id, bool_or(state in ${LIVE}) as live, max(created_at) as started, max(coalesce(ended_at, updated_at)) as ended
         from core.sandboxes where volume is not null and volume = coalesce($4, volume) group by workspace_id, volume, task_id) v
       left join core.tasks t on t.workspace_id = v.workspace_id and t.id = v.task_id
       where not v.live and (
         v.ended < $1
         or (t.status in ('done', 'cancelled') and t.updated_at < $2 and v.started <= t.updated_at))
       order by (t.status in ('done', 'cancelled') and v.started <= t.updated_at) desc, v.ended
       limit $3`,
      [cutoff(ages.idleDays), cutoff(ages.closedDays), limit, volume ?? null],
    );
  // One volume, if it is still due: a task reopened or a box queued since the batch was read keeps it. True when it went.
  const reclaim = async (r: Record<string, unknown>, ages: Ages): Promise<boolean> => {
    const volume = z.string().parse(r.volume);
    try {
      return await store.tx(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [volume]);
        // The task row stays as read until the removal commits: a reopen waits for it, then finds the volume gone and starts afresh.
        if (r.task_id) await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for share", [r.workspace_id, r.task_id]);
        if (!(await due(tx, ages, volume, 1)).rowCount) return false;
        // Docker keeps a volume a container still mounts: left for the next pass.
        if (!(await launcher.removeVolume(volume))) return false;
        await tx.query("update core.sandboxes set volume = null where volume = $1", [volume]);
        await tx.query("delete from core.volume_claims where workspace_id = $1 and volume = $2", [r.workspace_id, volume]);
        return true;
      });
    } catch (e) {
      console.error(`sandbox: volume ${volume} could not be reclaimed`, e);
      return false;
    }
  };
  const days = { idleDays: VOLUME_IDLE_DAYS, closedDays: VOLUME_CLOSED_DAYS };
  for (const r of (await due(store.pool, days)).rows) await reclaim(r, days);

  // Docker has workspace volumes no sandbox row names: a run whose rows went before its volume did, or a row deleted while its
  // volume stood. Narrowed here to the ones no row and no open task claims, and whose task, when there is one, closed past the
  // closed day; non-`ws-*` volumes (app data, Postgres) never enter. A launcher that cannot list them leaves this pass as it was.
  const ageDays = (createdAt: number) => (now.getTime() - createdAt) / DAY;
  let orphans: { name: string; createdAt: number; dueAt: number }[] = [];
  let owners = new Map<string, VolumeTask[]>();
  let roster = new Map<string, string[]>();
  // The DB clock the inventory is read after, so a move committed since is re-read under the volume's lock (the app clock and
  // the DB's need not agree).
  let readAt = now;
  let inRows = 0, onOpenTasks = 0, found = 0, listed = false;
  try {
    const volumes = await launcher.volumes();
    const named = new Set((await store.pool.query("select distinct volume from core.sandboxes where volume is not null")).rows.map((r) => z.string().parse(r.volume)));
    readAt = z.date().parse((await store.pool.query("select now() as at")).rows[0]?.at);
    roster = await agentRoster(store.pool);
    owners = await taskVolumes(store.pool, cutoff(VOLUME_CLOSED_DAYS), roster);
    listed = true;
    for (const v of volumes) {
      if (!WORKSPACE_VOLUME.test(v.name)) continue;
      found++;
      if (named.has(v.name)) {
        inRows++;
        continue;
      }
      const claimed = owners.get(v.name) ?? [];
      if (claimed.some((t) => t.status !== "done" && t.status !== "cancelled")) {
        onOpenTasks++;
        continue;
      }
      const createdAt = Date.parse(v.createdAt);
      // A closed task's own closing time holds its volume through the closed day, however old Docker's creation time says the
      // volume is; a volume no task claims takes Docker's time.
      if (Number.isFinite(createdAt)) orphans.push({ name: v.name, createdAt, dueAt: claimed.reduce((at, t) => Math.max(at, t.updated_at.getTime()), createdAt) });
    }
  } catch (e) {
    console.error("sandbox: the launcher's workspace volumes could not be read", e);
  }
  // One orphan, if it still is one: a launch on the name takes the same lock, so its row is seen here, and ownership is read
  // again under the lock (not from the pass's inventory), with each task row locked as the rowed path locks one, so a
  // reassignment, reopen or close waits for the removal and is read after it.
  const reclaimOrphan = async (o: { name: string; createdAt: number }, pressed: boolean): Promise<boolean> => {
    try {
      return await store.tx(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [o.name]);
        if ((await tx.query("select 1 from core.sandboxes where volume = $1 limit 1", [o.name])).rowCount) return false;
        let dueAt = o.createdAt;
        for (const owner of await ownersOf(tx, o.name, readAt, roster)) {
          const read = (await tx.query("select status, updated_at from core.tasks where workspace_id = $1 and id = $2 for share", [owner.workspace_id, owner.id])).rows[0];
          if (!read) continue;
          if (z.string().parse(read.status) !== "done" && z.string().parse(read.status) !== "cancelled") return false;
          dueAt = Math.max(dueAt, z.date().parse(read.updated_at).getTime());
        }
        // Under pressure the age and the closed day wait, as they do for the rowed volumes.
        if (!pressed && dueAt >= cutoff(VOLUME_CLOSED_DAYS).getTime()) return false;
        // Docker keeps a volume a container still mounts: left for the next pass.
        if (!(await launcher.removeVolume(o.name))) return false;
        await tx.query("delete from core.volume_claims where volume = $1", [o.name]);
        return true;
      });
    } catch (e) {
      console.error(`sandbox: orphan volume ${o.name} could not be reclaimed`, e);
      return false;
    }
  };
  let reclaimed = 0, kept = 0;
  const removed = new Set<string>();
  const reclaimOrphanLogged = async (o: { name: string; createdAt: number; dueAt: number }, pressed: boolean): Promise<boolean> => {
    if (!(await reclaimOrphan(o, pressed))) {
      kept++;
      return false;
    }
    reclaimed++;
    removed.add(o.name);
    console.log(`sandbox: reclaimed orphan volume ${o.name} (${ageDays(o.dueAt).toFixed(1)} days old)`);
    return true;
  };
  // The days' pass is bounded by removals, as the rowed one is: a volume Docker keeps (a container still mounts it) is passed
  // over, so the ones behind it are still reached; the rest wait for the next pass, or for pressure.
  for (const o of orphans) {
    if (reclaimed >= batch) break;
    if (o.dueAt >= cutoff(VOLUME_CLOSED_DAYS).getTime()) continue;
    await reclaimOrphanLogged(o, false);
  }

  try {
    const left = async () => {
      const d = await launcher.disk();
      return { free: d.free, reserve: reserveBytes(d.total) };
    };
    const first = await left();
    if (first.free < first.reserve) {
      const pressed = { idleDays: 0, closedDays: 0 };
      let room = false;
      // Not in batches: this runs hourly, and a disk running out cannot wait 25 volumes an hour. A volume Docker keeps is passed over.
      for (const r of (await due(store.pool, pressed, undefined, null)).rows) {
        if (!(await reclaim(r, pressed))) continue;
        const d = await left();
        if (d.free >= d.reserve * 1.5) {
          room = true;
          break;
        }
      }
      // Orphans join the zero-age path: under pressure the age rule waits, as it does for a rowed volume.
      if (!room)
        for (const o of orphans) {
          if (removed.has(o.name)) continue;
          if (!(await reclaimOrphanLogged(o, true))) continue;
          const d = await left();
          if (d.free >= d.reserve * 1.5) break;
        }
    }
  } catch (e) {
    // The days above ran; a launcher that cannot say how much room is left is the next pass's to ask again.
    console.error("sandbox: the launcher's disk could not be read", e);
  }
  if (listed) console.log(`sandbox: workspace volumes: ${found} found (${inRows} in sandboxes, ${onOpenTasks} on open tasks), ${orphans.length} orphans, ${reclaimed} reclaimed${kept ? `, ${kept} kept` : ""}`);
}

// A closed task's volume is trimmed once its boxes are done (reclaimVolumes removes it a day later): dependencies, package caches
// and build output go, the checkouts and their changes stay. Each volume once per closing: a run started later (the task reopened)
// leaves rows not yet trimmed, so the next closing trims again. Under the volume's lock, like a launch and a removal.
export async function trimClosedVolumes(store: Store, launcher: LauncherClient, image: string, now: Date, batch = 5): Promise<void> {
  // The closed volumes whose boxes are done and that no trim has covered since: asked for the batch, and again for one volume under its lock.
  const due = (db: Pick<Tx, "query">, volume: string | null, limit: number) =>
    db.query(
      `select v.volume from (
         select task_id, volume, workspace_id, bool_or(state in ${LIVE}) as live, max(created_at) as started, bool_or(volume_trimmed_at is null) as untrimmed
         from core.sandboxes where volume is not null and volume = coalesce($2, volume) group by workspace_id, volume, task_id) v
       join core.tasks t on t.workspace_id = v.workspace_id and t.id = v.task_id
       where not v.live and v.untrimmed and t.status in ('done', 'cancelled') and v.started <= t.updated_at
       order by v.started, v.volume
       limit $1`,
      [limit, volume],
    );
  for (const r of (await due(store.pool, null, batch)).rows) {
    try {
      const volume = z.string().parse(r.volume);
      await store.tx(async (tx) => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [volume]);
        // A task reopened or a box queued since the read keeps its dependencies. A run admitted after this check waits on the lock
        // above and finds the volume trimmed, with the note to install again.
        if (!(await due(tx, volume, 1)).rowCount) return;
        await launcher.trimVolume(volume, image);
        await tx.query("update core.sandboxes set volume_trimmed_at = $2 where volume = $1 and volume_trimmed_at is null", [volume, now]);
      });
    } catch (e) {
      console.error(`sandbox: volume ${String(r.volume)} could not be trimmed`, e);
    }
  }
}

// The shared package cache is wiped once it passes this size: it only saves downloads, and holds every version any task installed.
const PKG_CACHE_MAX_BYTES = 20e9;
// The cap costs a container run, and the cache fills over hours: once an hour is enough, not every pass.
const CAP_EVERY_MS = 60 * 60_000;
// Only while no session runs on it: one installing from it would lose files mid-run. A session with its own cache (the plan
// login, or untrusted code) does not hold the shared one back. True when the launcher was asked.
export async function capPackageCache(store: Store, launcher: LauncherClient, image: string): Promise<boolean> {
  const shared = `select 1 from core.sandboxes s where s.kind = 'session' and s.state in ${LIVE}
    and not (s.spec ? 'plan' or exists (select 1 from core.code_untrusted u where u.workspace_id = s.workspace_id and u.task_id = s.task_id)) limit 1`;
  if ((await store.pool.query(shared)).rowCount) return false;
  await launcher.capPackageCache(image, PKG_CACHE_MAX_BYTES);
  return true;
}

// The branches agent boxes uploaded for `code.publish` and left staged in the kernel's cache go with the box's volume (legacy's bundles lived
// in the workspace): those of a box whose volume is gone, or that has no row. Read from the rows each pass, so a pass lost to a restart is made up.
export async function sweepStaged(store: Store, git: Pick<GitCache, "sweepStaged">): Promise<void> {
  // Asked per ref after it was found, so a box that started and uploaded during the walk is never taken for gone.
  await git.sweepStaged(async (id) => (await store.pool.query("select 1 from core.sandboxes where id = $1 and volume is not null and spec->>'mode' = 'agent'", [id])).rowCount !== 0);
}

// A generation that never started left no checkpoint of its own: the one it was to resume from stands.
function kept(r: Row, result: Completion): Completion {
  if (r.kind !== "session" || !("exit" in result) || result.exit !== "stopped" || result.checkpoint !== null) return result;
  const from = CodeSessionSpec.safeParse(r.spec).data?.resumeFrom;
  return from?.sandbox === r.id ? { ...result, checkpoint: from.checkpoint } : result;
}

function completion(kind: Row["kind"], raw: unknown): Completion | null {
  if (raw === null || raw === undefined) return null;
  const parsed = kind === "session" ? SessionResult.safeParse(raw) : kind === "check" ? CheckResult.safeParse(raw) : kind === "build" ? BuildResult.safeParse(raw) : undefined;
  return parsed?.success ? parsed.data : null;
}

// The snapshot's tar file with the pinned `judge/` folder (the kernel's own tar of the module's files) appended, and `out/`:
// the spec at `out/spec.json` (with the repo and head, each `merge_base` field resolved to the merge base of it, or of its
// branch's tip read now, and the head) and each commit the spec names laid once, as `out/<field>/` of the first field naming it (legacy `checkjobs.ts` inBox),
// which start in the box's out folder; each `input` field's uploaded file is laid whole as `out/<field>`. A commit the repo can't give is no snapshot: the check ends with no receipt.
async function checkContext(git: GitCache, spec: CheckSpec, judge: Buffer | null, input: (sha256: string) => Promise<Buffer | undefined>): Promise<{ file: string; done(): void }> {
  const tree = await git.archive(spec.repo, spec.sha, "ws/");
  const root = mkdtempSync(join(tmpdir(), "ahq-chk-"));
  try {
    if (judge) {
      writeFileSync(join(root, "judge.tar"), judge);
      await run(["tar", "-xf", join(root, "judge.tar"), "-C", root]);
      await run(["tar", "-rf", tree.file, "-C", root, "judge"]);
    }
    const values = { ...spec.spec };
    mkdirSync(join(root, "out"));
    const laid = new Set<string>();
    const tips = new Map<string, string | null | undefined>();
    for (const [field, kind] of Object.entries(spec.recipe.kinds ?? {})) {
      if (kind === "input") {
        // An uploaded file (`checks.input`), laid whole as the file `out/<field>` (a copy, mode 0444); none given lays none.
        if (!values[field]) continue;
        const bytes = await input(values[field]);
        if (!bytes || createHash("sha256").update(bytes).digest("hex") !== values[field]) throw new Error(`the input ${field} (${values[field].slice(0, 12)}) is gone`);
        writeFileSync(join(root, "out", field), bytes, { mode: 0o444 });
        continue;
      }
      if (kind !== "sha" && kind !== "merge_base") continue;
      const given = values[field] ?? "";
      // A branch is read from the code host now, at the check's start: a PR's base as it stands, never as an old event had it.
      // Read once per check: two fields naming one branch get the same tip.
      const from = kind === "merge_base" && !SHA.test(given) ? (tips.get(given) ?? tips.set(given, await git.remoteTip(spec.repo, given)).get(given)) : given;
      if (!from) throw new Error(`${spec.repo} has no branch ${given.slice(0, 200)}`);
      const sha = kind === "merge_base" ? await git.commonBase(spec.repo, from, spec.sha) : from;
      if (!sha) throw new Error(`${spec.repo} has no merge base of ${from.slice(0, 12)} and the head`);
      values[field] = sha;
      // Each commit once, under the first field naming it (legacy): a recipe compares the spec's shas to find the others.
      if (laid.has(sha)) continue;
      laid.add(sha);
      const t = await git.archive(spec.repo, sha, `out/${field}/`);
      try {
        await run(["tar", "-xf", t.file, "-C", root]);
      } finally {
        t.done();
      }
    }
    writeFileSync(join(root, "out", "spec.json"), JSON.stringify({ ...values, repo: spec.repo, head: spec.sha }));
    await run(["tar", "-rf", tree.file, "-C", root, "out"]);
    // One the launcher would refuse ends the check here, never retried as it is.
    if (statSync(tree.file).size > CONTEXT_MAX) throw new Error(`the check's context is over ${CONTEXT_MAX / 1024 ** 3} GiB`);
    return tree;
  } catch (e) {
    tree.done();
    throw e;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function run(argv: string[]): Promise<void> {
  const p = Bun.spawn(argv, { stdout: "ignore", stderr: "pipe", env: { PATH: process.env.PATH ?? "", COPYFILE_DISABLE: "1" } });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${argv[0] ?? ""} failed: ${err.trim().slice(0, 300)}`);
}

async function contextTar(skills: string[], dirOf: (id: string) => string | undefined): Promise<Uint8Array<ArrayBuffer>> {
  const root = mkdtempSync(join(tmpdir(), "ahq-ctx-"));
  try {
    mkdirSync(join(root, "skills"));
    for (const id of skills) {
      const dir = dirOf(id);
      // Regular files and folders only: the launcher refuses a link in a context, and a skill's link is never followed.
      if (dir) cpSync(dir, join(root, "skills", id), { recursive: true, filter: (src) => !lstatSync(src).isSymbolicLink() });
    }
    const p = Bun.spawn(["tar", "-cf", "-", "-C", root, "skills"], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", COPYFILE_DISABLE: "1" } });
    const [bytes, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`the context could not be packed: ${err.trim().slice(0, 300)}`);
    return new Uint8Array(bytes);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Claude Code's own error for a plan limit or a lost sign-in (models' `claudeErrorKind`), as the pause its agent run waits out. */
export function planPause(error: string, resetAt?: string): Pause | undefined {
  const kind = claudeErrorKind(error);
  return kind === "quota" || kind === "auth" ? { kind, message: error.slice(0, 300), ...(kind === "quota" && resetAt ? { resetAt } : {}) } : undefined;
}
