import { cpSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BuildResult, CheckResult, SessionResult, SessionSpec, type LaunchSpec, type Limits, type RunView } from "../../launcher/protocol.ts";
import type { Engine } from "../engine/index.ts";
import { append } from "../events/index.ts";
import { SandboxId, TaskId, WorkspaceId } from "../kinds/index.ts";
import { closeEnvelope, interruptChildren, type TrueUp } from "../policy/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { resumeWait, serialPass } from "../work/index.ts";
import type { LauncherClient } from "./client.ts";
import { desiredRun, queuedExpiryMs, sandboxStep, type Completion, type ItemOwner, type SandboxEffect, type SandboxState, type StopReason } from "./decide.ts";

// The one mover of sandboxes: it drives the launcher toward what each row and its work item want. Launcher hints and
// NOTIFY only wake it; the row is the record [R:core.sandbox-one-record]. One kernel holds it at a time (an advisory
// lock per pass); every row state has this as its next mover and `deadline_at` or the queue expiry as its deadline.

export type ReconcileDeps = {
  launcher: LauncherClient;
  engine: Engine;
  // The box's one credential, bound to the sandbox and generation.
  mint(id: SandboxId, gen: number): string;
  // A skill's folder by id (the module host's skill index), copied read-only into the harness home.
  skillDir(ws: WorkspaceId, id: string): string | undefined;
  // The computer image a session runs (prebuilt repo images are Task 8's).
  image(): string;
  // The live setting `computers_max` for a workspace.
  computersMax(ws: WorkspaceId): number;
  now(): Date;
  trueUp?: TrueUp;
  // Phase 7's reopen gate: no lock and no launcher call before it resolves.
  whenOpen(): Promise<void>;
};

export const SESSION_LIMITS: Limits = { memoryMb: 8192, cpus: 4, pids: 4096 };
const LOCK = "select pg_try_advisory_lock(hashtext('sandbox-reconciler')) as ok";
const UNLOCK = "select pg_advisory_unlock(hashtext('sandbox-reconciler'))";
const RECORD_DAYS = 62;
const RETAIN_BATCH = 25;
const RUN_DAYS = 14;
const DAY = 86_400_000;

const Row = z.object({
  workspace_id: WorkspaceId,
  id: SandboxId,
  kind: z.enum(["session", "check", "build", "claude"]),
  state: z.enum(["launching", "running", "stopping"]),
  gen: z.number(),
  relaunches: z.number(),
  stop_reason: z.enum(["deadline", "stopped", "superseded", "reassigned", "disabled", "closed"]).nullable(),
  queued_at: z.date(),
  deadline_at: z.date().nullable(),
  spec: z.unknown(),
  envelope: z.string().nullable(),
  wait: z.string().nullable(),
  task_id: TaskId.nullable(),
  volume: z.string().nullable(),
  item: z.enum(["open", "done", "abandoned"]).nullable(),
  assigned: z.boolean().nullable(),
  enabled: z.boolean().nullable(),
  live: z.boolean().nullable(),
});
type Row = z.infer<typeof Row>;

export function startReconciler(store: Store, d: ReconcileDeps, o: { backstopMs: number } = { backstopMs: 5000 }) {
  const started = d.now();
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

  async function tick() {
    const { rows } = await store.pool.query(
      `select s.workspace_id, s.id, s.kind, s.state, s.gen, s.relaunches, s.stop_reason, s.queued_at, s.deadline_at, s.spec, s.envelope::text as envelope,
              s.wait, s.task_id, s.volume,
              case when t.status in ('done', 'cancelled') then 'done' else wi.state end as item,
              t.assignee_agent_id = wi.agent_id as assigned, g.enabled, (p.live_run is not null) as live
       from core.sandboxes s
       left join core.work_items wi on wi.workspace_id = s.workspace_id and wi.id = s.work_item
       left join core.tasks t on t.workspace_id = wi.workspace_id and t.id = wi.task_id
       left join core.agents g on g.workspace_id = wi.workspace_id and g.id = wi.agent_id
       left join core.pending p on p.workspace_id = wi.workspace_id and p.agent_id = wi.agent_id and p.task_id = wi.task_id and p.item = wi.id
       where s.state in ('launching', 'running', 'stopping')
       order by s.queued_at, s.id`,
    );
    const live = rows.map((r) => Row.parse(r));
    const runs = new Map((await d.launcher.runs()).map((v) => [v.id, v]));
    // Running computers per workspace: rows the launcher has a container for, whatever their kind.
    const busy = new Map<string, number>();
    for (const r of live) if (runs.get(r.id)?.state === "running") busy.set(r.workspace_id, (busy.get(r.workspace_id) ?? 0) + 1);
    for (const r of live) {
      try {
        await one(r, runs.get(r.id), busy);
      } catch (e) {
        console.error(`sandbox: ${r.id} could not be reconciled`, e);
      }
    }
    await removeFinished();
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
      const spec = relaunch && r.kind === "session" && checkpoint !== null ? { ...SessionSpec.parse(r.spec), resumeFrom: { sandbox: r.id, checkpoint } } : undefined;
      const u = await tx.query(
        `update core.sandboxes set state = $4, gen = $5, relaunches = $6, stop_reason = $7, updated_at = now(),
           started_at = case when $4 = 'running' then coalesce(started_at, now()) else started_at end,
           queued_at = case when $8 then now() else queued_at end, spec = coalesce($9::jsonb, spec)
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
        if ((busy.get(r.workspace_id) ?? 0) >= d.computersMax(r.workspace_id)) continue;
        if ((await ensure(r, e.gen)) === true) busy.set(r.workspace_id, (busy.get(r.workspace_id) ?? 0) + 1);
      }
    }
  }

  // The context first (skills; a checkpoint is copied by the launcher from the session it resumes), then the run.
  async function ensure(r: Row, gen: number): Promise<boolean | "refused"> {
    if (r.kind !== "session") return false;
    const { rows } = await store.pool.query("select spec from core.sandboxes where workspace_id = $1 and id = $2 and gen = $3", [r.workspace_id, r.id, gen]);
    if (!rows[0]) return false;
    const spec = SessionSpec.parse(rows[0].spec);
    await d.launcher.context(r.id, await contextTar(spec.skills, (id) => d.skillDir(r.workspace_id, id)));
    const launch: LaunchSpec = {
      kind: "session", image: d.image(), token: d.mint(r.id, gen), limits: SESSION_LIMITS, deadlineAt: spec.deadlineAt, sessionJson: spec,
      ...(r.volume ? { volume: r.volume } : {}),
    };
    const out = await d.launcher.put(r.id, { gen, spec: launch });
    if ("busy" in out) return false;
    if ("refused" in out) {
      console.error(`sandbox: the launcher refused ${r.id}: ${out.refused}`);
      await exited({ ...r, gen }, { exit: "lost", why: "no_computer", checkpoint: null }, r.stop_reason);
      return "refused";
    }
    return true;
  }

  // The exit transaction: the result, the spend settled and the waiting step resumed, all at once.
  async function exited(r: Row, result: Completion, why: StopReason) {
    await store.tx(async (tx) => {
      const u = await tx.query(
        `update core.sandboxes set state = 'exited', result = $4, ended_at = now(), stop_reason = coalesce(stop_reason, $5), updated_at = now()
         where workspace_id = $1 and id = $2 and gen = $3 and state in ('launching', 'running', 'stopping') returning wait`,
        [r.workspace_id, r.id, r.gen, JSON.stringify(result), why],
      );
      if (!u.rowCount) return;
      if (r.envelope) await closeEnvelope(tx, { ws: r.workspace_id, id: r.envelope }, d.trueUp ? { trueUp: d.trueUp } : {});
      await event(tx, r, r.kind === "check" ? "check.finished" : r.kind === "build" ? "build.finished" : "sandbox.exited", { gen: r.gen });
      // The wait as it stands now: collect may have moved it to its late wait in the meantime.
      const wait = z.string().nullable().parse(u.rows[0]?.wait);
      if (r.kind === "session" && wait) await resumeWait({ tx, ws: r.workspace_id, engine: d.engine }, wait, { exited: true });
    });
  }

  async function event(tx: Tx, r: Row, kind: string, body: Record<string, unknown>) {
    await append(tx, r.workspace_id, { source: "core", sourceId: `${kind}:${r.id}:${String(body["gen"] ?? "")}`, kind, actor: { kind: "system" }, ...(r.task_id ? { taskId: r.task_id } : {}), body: { sandbox: r.id, ...body } });
  }

  // A finished run's containers go at once (collect reads only its row and folder); the folder stays for `continue` and
  // push until retention purges it.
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
  }

  // Retention under the same gate and lock as every other launcher call.
  async function retain() {
    if (!open || closed) return;
    const lock = await store.pool.connect();
    try {
      if (!(await lock.query(LOCK)).rows[0]?.ok) return;
      try {
        // A bounded batch per hold of the lock, so a backlog never keeps stops and launches waiting.
        await sandboxRetention(store, d.launcher, d.now(), RETAIN_BATCH);
      } finally {
        await lock.query(UNLOCK).catch(() => undefined);
      }
    } finally {
      lock.release();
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
    },
  };
}

// Retention (E7): a terminal work item's session rows go with its metadata (62 days), check and build rows after 14 days,
// and the launcher purges their run folders first.
export async function sandboxRetention(store: Store, launcher: LauncherClient, now: Date, batch = 500): Promise<void> {
  const { rows } = await store.pool.query(
    `select s.workspace_id, s.id, s.gen from core.sandboxes s left join core.work_items wi on wi.workspace_id = s.workspace_id and wi.id = s.work_item
     where s.state in ('exited', 'collected') and (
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

// A generation that never started left no checkpoint of its own: the one it was to resume from stands.
function kept(r: Row, result: Completion): Completion {
  if (r.kind !== "session" || !("exit" in result) || result.exit !== "stopped" || result.checkpoint !== null) return result;
  const from = SessionSpec.safeParse(r.spec).data?.resumeFrom;
  return from?.sandbox === r.id ? { ...result, checkpoint: from.checkpoint } : result;
}

function completion(kind: Row["kind"], raw: unknown): Completion | null {
  if (raw === null || raw === undefined) return null;
  const parsed = kind === "session" ? SessionResult.safeParse(raw) : kind === "check" ? CheckResult.safeParse(raw) : kind === "build" ? BuildResult.safeParse(raw) : undefined;
  return parsed?.success ? parsed.data : null;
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
