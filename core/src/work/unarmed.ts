import { z } from "zod";
import { AgentId, Authority, OPEN_TASK, TaskId, WorkspaceId, type Actor, type RunEndCode, log } from "../kinds/index.ts";
import { lowest } from "../policy/index.ts";
import { workspaces, type Store, type Tx, lockNumbering } from "../store/index.ts";
import { episodeKey, unarmedSql } from "./unarmed-sql.ts";
import { tellFiler, UNARMED_EVENT, unarmedFiler, type UnarmedWhy } from "./unarmed-event.ts";
import { closeOneRun, comment, createTask, notice, ONE_RUN, ONE_RUN_IDLE, requestUnarmed, saidOn, tellRequester, type W, type WorkDeps } from "./tasks.ts";
import { requesterOf } from "./requester.ts";
import { claimOnce, recordEffect } from "../engine/index.ts";

export { UNARMED_EVENT };

// Work that stays open with nothing armed to move it is a dead end. One predicate (`UNARMED`) decides, whoever asks: the run end and
// a dependency's close (each requests a check in its own transaction; `drain` runs it right after commit) and the hourly safety net
// (every task the predicate finds with no report). One report per episode, under the key a parked failure already uses (`episodeKey`
// of the task's newest work item), so whichever observer comes first reports and the rest find the claim. A filing module's claim is
// released when a new execution of the item starts, so a retried execution that ends unarmed is reported again.

const UNARMED = unarmedSql("$1", "$2", false);

const Candidate = z.object({ task: TaskId, agent: AgentId, item: z.string(), parked: z.boolean() });
type Candidate = z.infer<typeof Candidate>;

// Finished-and-idle items, and parked ones (a failure or refusal its run left owed): a parked item is told only to a filing module that
// reads `task.unarmed` (any other route told it when it parked), so both pass the same module-wait check below.
const candidates = async (tx: Pick<Tx, "query">, ws: WorkspaceId, task: TaskId | null): Promise<Candidate[]> => {
  const args = task === null ? [ws] : [ws, task];
  const sql = (parked: boolean) => `select u.*, ${parked} as parked from (${unarmedSql("$1", task === null ? null : "$2", false, parked)}) u`;
  return (await tx.query(`${sql(false)} union all ${sql(true)}`, args)).rows.map((r) => Candidate.parse(r));
};

/** How a parked item ended: the newest attempt on it (`refused` with its code, or `parked` with the failure). */
const parkedWhy = async (w: W, c: Candidate): Promise<{ kind: UnarmedWhy; reason?: string }> => {
  const { rows } = await w.tx.query("select state, why from core.attempts where workspace_id = $1 and task_id = $2 and work_item = $3 order by started_at desc limit 1", [w.ws, c.task, c.item]);
  return { kind: rows[0]?.state === "refused" ? "refused" : "parked", ...(typeof rows[0]?.why === "string" ? { reason: rows[0].why } : {}) };
};

const IDLE_WHY = "its run ended with nothing left to carry it on: no reminder, no task or event it waits on, nothing owed";
const DIGEST_TITLE = "Unarmed tasks need settling";
const DIGEST_HEADER = "Tasks with nothing to move them, each to settle:";
/** The settler's settle tasks, over the effect (`e`) that filed them. */
export const SETTLE_NOTICE = "(e.effect_key like 'settle:%' or e.effect_key like 'settle-digest:%')";
const digestLine = (number: number, title: string) => `- #${number} ${title.replace(/\s+/g, " ").trim().slice(0, 160)}`;
const digestBody = (lines: string[]) => [DIGEST_HEADER, ...lines].join("\n");
/** What a requester hears of an idle item and of a parked failure (a refusal is told only to a filing module). */
const TOLD = {
  idle: { title: "A delegated task has nothing to move it", body: "child.unarmed", notice: "decision", purpose: "idle", text: (number: number) => `Task #${number} stopped moving: ${IDLE_WHY}.` },
  parked: { title: "A delegated task failed", body: "child.failed", notice: "alert", purpose: "answer", text: (number: number, agent: string, why: string) => `Task #${number}: ${agent.slice(0, 80)}'s run failed: ${why.slice(0, 1000)}` },
} as const;

/**
 * An item's episode: `idle` (its run finished with nothing armed), `parked` (its run failed and waits for input or a Retry) or
 * `refused`. `from`: the run's end (`run`, a parked or refused item) or the check after commit (`check`). `ran`: the authority the
 * ending run held (by default the task's filing and its newest attempt's). `code`: the ended run's outcome code where the caller
 * knows it. `reply`: the failed run's own answer.
 */
export type Episode = { task: TaskId; agent: AgentId; item: string; kind: UnarmedWhy; from: "run" | "check"; by: Actor; reason?: string; code?: RunEndCode; reply?: string; ran?: Authority };

/**
 * The one report of an episode, under the item's episode key (callers hold the numbering lock: it may file the settler's task). A
 * filing module that reads `task.unarmed` is told by the check after commit, which honours the module's own waits; else whoever
 * asked hears an idle item, or a failure when it parks: the asking agent's input, the settler's task, or, for the owner's own task,
 * nothing pushed (the claim's `owner` result is the "Needs you" line). Answers whether the filing module is the one told.
 */
export async function reportEpisode(w: W, e: Episode, digest?: TaskId): Promise<boolean> {
  const at = z.object({ number: z.coerce.number(), gen: z.coerce.number(), name: z.string(), title: z.string() }).parse(
    (await w.tx.query(
      `select t.number, t.title, wi.exec_gen as gen, g.name from core.tasks t, core.work_items wi, core.agents g
       where t.workspace_id = $1 and t.id = $2 and wi.workspace_id = $1 and wi.id = $3 and g.workspace_id = $1 and g.id = $4`,
      [w.ws, e.task, e.item, e.agent],
    )).rows[0],
  );
  const fact = { task: e.task, agent: e.agent, number: at.number, item: e.item, gen: at.gen, why: e.kind, ...(e.reason ? { reason: e.reason } : {}) };
  const module = await unarmedFiler(w, fact);
  if (module && e.from === "run") {
    await requestUnarmed(w, [e.task]);
    return true;
  }
  // A notice task's own failed or refused run is recorded on its own task, never routed as another notice: a mass pass cannot make a chain.
  const noticeTask = e.kind !== "idle" && Boolean((await w.tx.query(`select 1 from core.effects e where e.workspace_id = $1 and e.ref_id = $2 and e.kind = 'create_task' and ${SETTLE_NOTICE} limit 1`, [w.ws, e.task])).rowCount);
  if (!module && noticeTask) {
    if (await claimOnce(w, episodeKey(e.item), e.item, "episode")) {
      await notice(w, e.task, { body: `This notice's run ${e.kind === "refused" ? "was refused" : "failed"}: ${(e.reason ?? "").slice(0, 1000)}. No further notice task was filed.`, by: { kind: "system" }, effectKey: `settle-notice:${e.item}` });
      await recordEffect(w, episodeKey(e.item), e.task, { to: "notice", why: e.kind, ...(e.reason ? { reason: e.reason.slice(0, 1000) } : {}) });
    }
    return true;
  }
  // A refusal is told only to a filing module, and a parked item the check finds again was told to its requester when it parked.
  if (!module && (e.kind === "refused" || (e.kind === "parked" && e.from === "check"))) return false;
  if (!(await claimOnce(w, episodeKey(e.item), e.item, "episode"))) return Boolean(module);
  if (module) {
    await tellFiler(w, module, fact);
    return true;
  }
  const told = TOLD[e.kind === "idle" ? "idle" : "parked"];
  const route = await requesterOf(w, e.task, told.purpose);
  // A spend-limit outcome is paged on its own; the generic parked-failure notice would duplicate it for the owner.
  if (e.kind === "parked" && e.code === "spend_limit" && route.kind === "owner") {
    await recordEffect(w, episodeKey(e.item), e.task, { to: "owner" });
    return false;
  }
  // An idle item with no asking agent is the settler's: one open digest holds every such item, so a mass pass files one task.
  if (route.kind === "settler" && e.kind === "idle") {
    const line = digestLine(at.number, at.title);
    const added = await addToSettlerDigest(w, route.agent, { task: e.task, item: e.item, number: at.number, title: at.title, line }, digest);
    // The append and its wake commit together: a lost wake would leave the item claimed but never announced.
    if (added.appended) await comment(w, added.task, { body: `Added to the settle digest:\n${line}`, by: { kind: "system" }, effect: { key: `settle-digest-added:${e.item}`, item: e.item } });
    await recordEffect(w, episodeKey(e.item), e.task, { to: "digest", digest: added.task });
    return false;
  }
  const why = e.kind === "idle" ? IDLE_WHY : (e.reason ?? "");
  const earlier = await saidOn(w, e.task);
  // No more than the task was filed with or the run that ended held, whatever the earlier words carried.
  const authority = lowest([...(await filedAndRan(w, e)), ...earlier.map((x) => x.authority)]);
  const to = await tellRequester(w, e.task, told.purpose, {
    key: episodeKey(e.item),
    item: e.item,
    title: told.title,
    body: { kind: told.body, child: e.task, number: at.number, why, ...(e.reply ? { reply: e.reply } : {}), ...(earlier.length ? { earlier: earlier.map((x) => x.body) } : {}) },
    notice: { kind: told.notice, text: told.text(at.number, at.name, why) },
    by: e.by,
    authority,
  });
  await recordEffect(w, episodeKey(e.item), e.task, { to: to.kind });
  return false;
}

/**
 * The settler's one open digest: a task joined to an effect keyed `settle-digest:<settler>:<generation>`. A closed digest is not
 * found, so the next generation files a new one. The body is the authoritative list; the pass's one comment wakes the settler.
 * `open` is the digest the check row-locked before the numbering lock; it is never looked up again here, under that lock, since a
 * wait on a task row there would invert the order (a digest that appeared since takes the next generation instead).
 */
async function addToSettlerDigest(w: W, settler: AgentId, item: { task: TaskId; item: string; number: number; title: string; line: string }, open: TaskId | undefined): Promise<{ task: TaskId; appended: boolean }> {
  const prefix = `settle-digest:${settler}:`;
  if (open) {
    const task = open;
    // A settler already running this digest has read its body; a line appended now would be lost when that run closes the task
    // (a close retires the comment's pending input) and the item is already claimed. File the next generation instead. The row
    // lock is held, so no run can start between this read and the append below.
    const running = Boolean((await w.tx.query("select 1 from core.attempts where workspace_id = $1 and task_id = $2 and state = 'running' limit 1", [w.ws, task])).rowCount);
    if (!running) {
      // A close or reassignment that won the row lock is no digest any more: fall through and file the next generation instead.
      const updated = await w.tx.query(
        `update core.tasks set body = case when body = '' then $3 else body || E'\\n' || $3 end, updated_at = now()
         where workspace_id = $1 and id = $2 and assignee_agent_id = $4 and ${OPEN_TASK()}`,
        [w.ws, task, item.line, settler],
      );
      if (updated.rowCount) return { task, appended: true };
    }
  }
  const generation = z.coerce.number().parse((await w.tx.query("select count(*) as n from core.effects where workspace_id = $1 and kind = 'create_task' and effect_key like $2", [w.ws, `${prefix}%`])).rows[0]?.n);
  const task = await createTask(w, {
    title: DIGEST_TITLE,
    body: digestBody([item.line]),
    assignee: { agent: settler },
    by: { kind: "system" },
    authority: "external",
    effect: { key: `${prefix}${generation + 1}`, item: settler },
    input: { key: `${prefix}${generation + 1}`, body: { kind: "unarmed.digest", items: [{ task: item.task, number: item.number, title: item.title }] } },
  });
  return { task, appended: false };
}

/** The settler's open digest, row-locked (the caller takes it before the numbering lock, the order every task update uses). */
async function lockedDigest(w: Pick<W, "tx" | "ws">, settler: AgentId): Promise<TaskId | undefined> {
  const id = (await w.tx.query(
    `select t.id from core.effects e join core.tasks t on t.workspace_id = e.workspace_id and t.id::text = e.ref_id
     where e.workspace_id = $1 and e.kind = 'create_task' and e.effect_key like $2 and t.assignee_agent_id = $3 and ${OPEN_TASK("t")}
     order by t.number desc limit 1 for no key update of t`,
    [w.ws, `settle-digest:${settler}:%`, settler],
  )).rows[0]?.id;
  return id === undefined ? undefined : TaskId.parse(id);
}

/** The task's filing authority and the ending run's (`ran`, else its newest attempt's). */
const filedAndRan = async (w: W, e: Episode): Promise<Authority[]> => {
  const created = z.object({ created_authority: Authority }).parse((await w.tx.query("select created_authority from core.tasks where workspace_id = $1 and id = $2", [w.ws, e.task])).rows[0]);
  if (e.ran) return [created.created_authority, e.ran];
  const ran = (await w.tx.query("select authority from core.attempts where workspace_id = $1 and task_id = $2 and agent_id = $3 order by started_at desc limit 1", [w.ws, e.task, e.agent])).rows[0];
  return [created.created_authority, ...(ran ? [Authority.parse(ran.authority)] : [])];
};

/**
 * Checks one task (or, with `null`, every task the predicate finds with no report) and reports the unarmed ones, once each. The
 * module-wait question runs between two transactions, never inside one; the second re-reads under the task lock, so a task that
 * got work, a wait or a close in between is left alone. Answers how many were reported.
 */
async function checkUnarmed(store: Pick<Store, "tx">, deps: WorkDeps, ws: WorkspaceId, task: TaskId | null): Promise<number> {
  const found = await store.tx((tx) => candidates(tx, ws, task));
  let reported = 0;
  for (const c of found) {
    if (deps.waits && (await deps.waits(c.task).catch(() => true))) continue;
    await store.tx(async (tx) => {
      const w: W = { ...deps, tx, ws };
      // The task's lock, then the numbering lock (a child's filing holds it until it commits): the last read sees what is committed.
      await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for no key update", [ws, c.task]);
      const first = (await candidates(tx, ws, c.task)).find((x) => x.item === c.item);
      if (!first) return;
      // A digest row lock comes before the numbering lock: assign takes the task row then the number, so the reverse would deadlock.
      const route = first.parked ? undefined : await requesterOf(w, first.task, "idle");
      const digest = route?.kind === "settler" ? await lockedDigest(w, route.agent) : undefined;
      // The numbering lock is taken even when a digest is found: a concurrent child's filing holds it until it commits, and only a
      // candidate read after it is granted sees that child (else the parent is reported or closed with a reachable child).
      await lockNumbering(tx, ws);
      const again = (await candidates(tx, ws, c.task)).find((x) => x.item === c.item);
      if (!again) return;
      // A finished one-run task is closed here when its run's wait question failed, and on the hourly sweep: once armed waits are gone.
      if (!again.parked && (await tx.query(`select 1 from core.tasks t where t.workspace_id = $1 and t.id = $2 and $3 = any(t.labels) and ${ONE_RUN_IDLE}`, [ws, again.task, ONE_RUN])).rowCount) {
        await closeOneRun(w, again.task, { kind: "system" });
        return;
      }
      await reportEpisode(w, { task: again.task, agent: again.agent, item: again.item, from: "check", by: { kind: "system" }, ...(again.parked ? await parkedWhy(w, again) : { kind: "idle" as const }) }, digest);
      reported++;
    });
  }
  return reported;
}

/** Runs every requested check (right after the transaction that asked), and deletes each request. */
export async function drainUnarmed(store: Store, deps: WorkDeps): Promise<void> {
  // Taken before it is run, so a request made while a check runs stays for the next pass; a check that fails puts its request back and the rest of the batch goes on.
  const rows = await store.pool.query("delete from core.unarmed_checks where (workspace_id, task_id) in (select workspace_id, task_id from core.unarmed_checks limit 200) returning workspace_id, task_id");
  for (const r of rows.rows.map((x) => z.object({ workspace_id: WorkspaceId, task_id: TaskId }).parse(x))) {
    try {
      await checkUnarmed(store, deps, r.workspace_id, r.task_id);
    } catch (err) {
      // Put back for the next pass; the rest of the batch still runs.
      log("error", "unarmed", `the check of task ${r.task_id} failed, it runs again`, err);
      await store.pool.query("insert into core.unarmed_checks (workspace_id, task_id) values ($1, $2) on conflict do nothing", [r.workspace_id, r.task_id]);
    }
  }
}

/** The safety net: the tasks the predicate finds with no report, whatever the request path missed (normally none: it reports nothing). */
export async function sweepUnarmed(store: Store, deps: WorkDeps): Promise<number> {
  let n = 0;
  for (const ws of await workspaces(store)) n += await checkUnarmed(store, deps, ws, null);
  return n;
}
