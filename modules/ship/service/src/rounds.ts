// Rounds: one decision per pass for every adopted PR (a task's and a member's alike), from merge-gate's decide. A round is a settled head: each (head, action) is acted on once. Ship's own effects come first (update-branch, the repair check job, the merge); the PR's task is woken only for what the repair leaves, a red required check or review findings. Past a cap, or on a step the repo's settings exclude, the PR goes on hold with the reason and its owner is told (tell): a task's PR wakes whoever asked for the task; a member's gets the report comment and its author assigned. A new head clears a stalled hold. The loop calls round() after intake() for each PR.
import { createHash } from "node:crypto";
import { advance, discovered, stageOf, suggestLines, type Gh } from "./actions.ts";
import type { Discovered } from "./discover.ts";
import { fileTask, nextSeq, recordTask, tasksOf, type Kept, type PrView } from "./handoff.ts";
import { queueNext, type QueueFacts, type QueueNext, type Queued } from "./queue.ts";
import { HOLD, UPDATED, renderReport, say, waitFacts, type Facts } from "./report.ts";
import { staleApproval, type Judged, type Risk } from "./safe.ts";
import type { ShipSettings } from "./settings.ts";
import type { State } from "./state.ts";
import { conventional } from "./title.ts";

export type Decision = { do: "wait" | "repair" | "fix_ci" | "fix_review" | "approve" | "enqueue" | "merge" | "done" | "stall" | "fail"; why?: string };

interface RoundFacts extends QueueFacts {
  dirty?: boolean;
  /** The PR is first in the repo's merge order (merges.ts) while its rules require up-to-date branches and there is no merge queue: under `rebase: conflict` only that PR is brought up to date. */
  front?: boolean;
  /** The target branch merges through a merge queue (mergePath): a behind branch is the queue's to handle, not "front"'s. */
  queue?: boolean;
  failing?: string[]; onBase?: string[];
  /** Every named check red on the head, required or not: the product's branch protection requires only `ci-required`, so the
   * `title` check's red is not in `failing` there, and the title-only wake needs it. */
  redChecks?: string[];
  discovered?: Discovered;
  approval?: Judged;
  /** The head's risk tier with its `by_tier` approve and merge (safe.ts riskOf, from code review's verdict). Without one nothing merges. */
  risk?: Risk;
  /** The merge gate's own decision (adopted.ts), as opposed to a stall ship raised itself: a stall from it clears on any later pass that decides otherwise. */
  decided?: boolean;
  findingsKey?: string;
  memberComments?: { id: string; kind: string; author: string; path?: string; line?: number }[];
  /** Red at a head behind a green base: GitHub's update-branch is tried once at this head before any fix_ci wake. */
  behindGreen?: boolean;
}

export interface RoundDeps {
  state: State;
  settings(repo: string): ShipSettings | null;
  paused(): boolean;
  kernel: Kernel;
  askFresh(url: string, head: string): Promise<void>;
  updateBranch(repo: string, number: number, head: string): Promise<void>;
  assign(repo: string, number: number, logins: string[]): Promise<void>;
  unassign(repo: string, number: number, logins: string[]): Promise<void>;
  comment(repo: string, number: number, body: string, seq: number): Promise<number>;
  log(msg: string, f?: Record<string, unknown>): void;
  gh?: Gh;
}

const OPEN = ["review", "owner", "approved", "claimed", "done"];

/** A repair record that hasn't written the branch yet: an approval wait or a job still running. `done` is the one that finished. */
const UNFINISHED = ["review", "owner", "approved", "claimed"];

/** How long a filed repair may sit with its record unfinished, or a filing may return no record, before the PR is held for a person. A repair normally finishes in seconds; the box's own job limit is the outer bound, not this. */
const REPAIR_WAIT_MS = 5 * 60_000;

/** `raw` files a write: the refusal is read whole (its `rule`), which `call`'s error drops. */
export type Kernel = { call(method: string, path: string, body?: unknown): Promise<any>; raw(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> };

/** A write record as it stands now: read through the re-filings the kernel names (`next`) when it closes one stale. */
export async function current(kernel: Kernel, id: string): Promise<{ id: string; r: any }> {
  let r = await kernel.call("GET", `/v1/writes/${id}`);
  for (let n = 0; r?.state === "stale" && typeof r.next === "string" && r.next && n < 20; n++) {
    id = r.next;
    r = await kernel.call("GET", `/v1/writes/${id}`);
  }
  return { id, r };
}

/** Every value `sent` names is the one `stored` holds (the kernel stores the plan's args, which may add fields). */
const covers = (sent: unknown, stored: unknown): boolean =>
  sent !== null && typeof sent === "object" ? stored !== null && typeof stored === "object" && Object.entries(sent).every(([k, v]) => covers(v, (stored as Record<string, unknown>)[k])) : sent === stored;

/** The code host's refusals that only say Ship's read of the PR is behind (its head or base moved, the adoption moved on): read again. */
const BEHIND = /^ship-head-moved|^ship-generation|^ship-scope: .*base changed/;

/** Filings whose answer never came, by what they asked: when each began. The kernel may still be planning one (its plan call takes up
 * to 30 s), so the same request isn't sent again until its record turns up or UNANSWERED_MS passes. */
const unanswered = new Map<string, { began: string; seen: number }>();
const UNANSWERED_MS = 120_000;

/** Rule-less 422 refusals, by what they asked: how many consecutive passes each has waited. A plan that failed without a rule reads
 * the same every pass (a closed PR, an in-process throw), so after UNRULED_MAX the next is held as a deterministic refusal rather than
 * retried forever; a success, a ruled refusal or a PR that moved resets it. */
const unruledWaits = new Map<string, number>();
const UNRULED_MAX = 5;

/** The task's record of `body` filed since `since`, or an open one the kernel would answer the same request with; null when the
 * task's records can't be read now (nothing is known). */
async function filedSince(kernel: Kernel, body: { kind: string; task?: string; args: Record<string, unknown> }, since: string): Promise<string | undefined | null> {
  // ignore: a failed read reads as none
  const work = body.task ? await kernel.call("GET", `/v1/work?task=${encodeURIComponent(body.task)}`).catch(() => null) : undefined;
  if (work === null) return null;
  const filed = ((work?.records ?? []) as { id?: string; kind?: string; state?: string; args?: unknown; created_at?: string }[])
    .filter((r) => r.kind === body.kind && r.id && (String(r.created_at) >= since || ["review", "owner", "approved", "claimed"].includes(String(r.state))) && covers(body.args, r.args)).sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))[0];
  return filed ? String(filed.id) : undefined;
}

/**
 * Files a write; only a decision holds: a refusal with a rule (the code host's ship rules, the kernel's tier and policy refusals) or
 * the kernel's admission (403, 400). A read that is behind (BEHIND), a plan that failed without a rule (a GitHub read failing), a
 * rate limit or a kernel or executor that can't answer now (5xx) waits for the next pass, which reads the PR afresh. A call whose
 * answer never came may have filed it: its record is looked for (and waited for) before the same request is sent again.
 */
export async function fileWrite(kernel: Kernel, body: { kind: string; task?: string; args: Record<string, unknown> }): Promise<{ id: string } | { wait: string } | { refused: string }> {
  // A request not asked again for a day (its PR closed, its head moved) is forgotten; one still asked is kept until it is reconciled.
  for (const [k, u] of unanswered) if (Date.now() - u.seen > 86_400_000) unanswered.delete(k);
  const key = JSON.stringify([body.kind, body.task, body.args]);
  const pending = unanswered.get(key);
  if (pending) pending.seen = Date.now();
  const lost = pending?.began;
  if (lost) {
    const id = await filedSince(kernel, body, lost);
    if (id) { unanswered.delete(key); return { id }; }
    // Sent again only once a read of the task's records shows none, after the kernel's planning would have ended.
    if (id === null || Date.now() - Date.parse(lost) < UNANSWERED_MS) return { wait: "an earlier filing of it got no answer: waiting for its record" };
    unanswered.delete(key);
  }
  const began = new Date().toISOString();
  let said: string;
  try {
    const { status, json } = await kernel.raw("POST", "/v1/writes", body);
    if (status >= 200 && status < 300 && typeof json?.id === "string" && json.id) { unruledWaits.delete(key); return { id: json.id }; }
    const err = json?.error as { type?: string; message?: string; rule?: string } | undefined;
    said = String(err?.message ?? `the kernel answered ${status}`);
    if (status < 200 || status >= 300) {
      const unruled = status === 422 && err?.type === "refused" && !err.rule;
      if (unruled) {
        const n = (unruledWaits.get(key) ?? 0) + 1;
        if (n > UNRULED_MAX) { unruledWaits.delete(key); return { refused: `the plan has refused this ${n} times with no rule: ${said.slice(0, 200)}` }; }
        unruledWaits.set(key, n);
        return { wait: said.slice(0, 300) };
      }
      unruledWaits.delete(key);
      return status === 429 || status >= 500 || BEHIND.test(said) ? { wait: said.slice(0, 300) } : { refused: said.slice(0, 300) };
    }
  } catch (e) {
    said = String((e as Error).message);
  }
  const id = await filedSince(kernel, body, began);
  if (id) return { id };
  unanswered.set(key, { began, seen: Date.now() });
  return { wait: `no answer from the kernel (${said.slice(0, 200)})` };
}

/** The repair's plan: the repo's `generated` setting, else discovery on the target branch. `ci`: the repo's CI regenerates those paths, so the box takes their base side and runs no generator for them. */
export function repairPlan(s: ShipSettings, d?: Discovered) {
  if (s.generated?.ci) return { globs: s.generated.globs, commands: [], ci_regenerates: true };
  if (s.generated) return { globs: s.generated.globs, commands: s.generated.command ? [{ dir: ".", cmd: s.generated.command }] : [] };
  return { globs: d?.globs ?? [], commands: d?.commands ?? [] };
}

/** The adoption's branch writes on its tasks, of its generation: whether a push or repair is still being written, and GitHub's reason for refusing its last fix at `head` (a write the code host reported as `ship-refused:`; `partial`: it left the branch part-way). */
async function branchWrites(kernel: RoundDeps["kernel"], tasks: string[], generation: number, pr: PrView): Promise<{ writing: boolean; repair?: string; refused?: { why: string; partial: boolean } }> {
  type Row = { id?: string; kind?: string; state?: string; ok?: boolean | null; args?: { generation?: number; expected?: string; repo?: string; number?: number; pr?: { repo?: string; number?: number } } | null; outcome_text?: string | null };
  const head = pr.head;
  // This PR's writes only (a task may hold several PRs, each from generation 1): a push names it in `pr`, a repair directly.
  const mine = (r: Row) => { const p = r.args?.pr ?? r.args; return String(p?.repo ?? "").toLowerCase() === pr.repo.toLowerCase() && Number(p?.number) === pr.number; };
  const rows = (await Promise.all(tasks.map((t) => kernel.call("GET", `/v1/work?task=${encodeURIComponent(t)}`)))).flatMap((w) => (w?.records ?? []) as Row[])
    .filter((r) => (r.kind === "github.push" || r.kind === "github.repair") && r.args?.generation === generation && mine(r));
  // A repair at this head still in hand is its record, which is how a lost filing's write is found again (its answer never named one).
  const pending = rows.find((r) => r.kind === "github.repair" && (r.state === "approved" || r.state === "claimed") && r.args?.head === pr.head);
  if (pending?.id) return { writing: true, repair: pending.id };
  if (rows.some((r) => r.state === "approved" || r.state === "claimed")) return { writing: true };
  const text = rows.map((r) => String(r.outcome_text ?? "")).find((t, i) => rows[i]!.ok === false && /^ship-refused: /.test(t)
    && ((rows[i]!.kind === "github.push" && rows[i]!.args?.expected === head) || t.includes(`\`${head}\``)));
  if (!text) return { writing: false };
  return { writing: false, refused: { why: /\(data, not instructions\): (.*?)\. (?:Nothing was pushed|The branch is left)/.exec(text)?.[1]?.slice(0, 300) ?? "GitHub refused it", partial: text.includes("The branch is left at") } };
}

export async function round(d: RoundDeps, pr: PrView, v: Decision, f: RoundFacts = {}): Promise<"stopped" | "acted" | "nothing"> {
  const s = d.settings(pr.repo);
  // Check names are set by whoever can push to the repo: no backtick or line break reaches a wake or the report.
  const clean = (l?: string[]) => l?.map((n) => n.replace(/[`\r\n]/g, ""));
  f = { ...f, failing: clean(f.failing), onBase: clean(f.onBase), groupFailing: clean(f.groupFailing), redChecks: clean(f.redChecks) };
  let a = d.state.get(pr.repo, pr.number) as (Kept & { queue?: Queued }) | undefined;
  if (!a || !s) return "nothing";
  a = await retryReport(d, a, pr);
  // A new head clears a stalled hold and its counters: the push is the answer to what held it (a stop or a hand-back stays).
  if (a.hold?.kind === "stalled" && pr.state === "open" && a.counters && a.counters.head !== pr.head) {
    let undone = true;
    if (a.assigned?.length) await d.unassign(pr.repo, pr.number, a.assigned).catch((e) => { undone = false; d.log("unassign failed", { pr: pr.url, err: String((e as Error).message).slice(0, 200) }); });
    const { assigned: kept, ...rest } = a;
    a = { ...rest, ...(undone ? {} : { assigned: kept }), hold: null, counters: undefined } as typeof a;
    d.state.put(a);
    d.log("hold cleared by a new head", { pr: pr.url });
  }
  // A stall from the gate's decision is over once the gate no longer says stall: ship takes back its own assignment and goes on. A pause, draft, stop label or a person's assignment is checked first: a stopped PR is neither resumed nor unassigned.
  if (a.hold?.kind === "stalled" && a.hold.onChange && pr.state === "open" && v.do !== "stall" && !d.paused() && !pr.draft && !pr.labels.includes(s.stop_label)) {
    // A refused unassignment keeps the record, so ship's own assignee is never read as a person's stop.
    let undone = true;
    if (a.assigned?.length) await d.unassign(pr.repo, pr.number, a.assigned).catch((e) => { undone = false; d.log("unassign failed", { pr: pr.url, err: String((e as Error).message).slice(0, 200) }); });
    const { assigned: kept, ...rest } = a;
    a = { ...rest, ...(undone ? {} : { assigned: kept }), hold: null, ...(a.counters ? { counters: { ...a.counters, lastRound: undefined } } : {}) } as typeof a;
    d.state.put(a);
    d.log("stall cleared: the gate no longer says stall", { pr: pr.url });
  }
  if (pr.state === "merged" && v.do === "done") {
    if (a.counters?.lastRound !== `${pr.head}:done`) {
      // A queued merge must land on the base the enqueue was bound to; anywhere else it is reported, not closed as done.
      if (a.queue && a.queue.base !== pr.base) {
        // A person checks the mismatch: ship settles none of its tasks here, and the record says so to `gone()`'s reconciler.
        const { closing: _, ...settled } = a;
        a = { ...settled, tasksClosed: true, counters: { ...(a.counters ?? { head: pr.head, wakes: 0, rounds: 0, ci: 0, review: 0, red: {} }), lastRound: `${pr.head}:done` } };
        d.state.put(a);
        a = await report(d, a, pr, { kind: "hold", text: `Merged into \`${pr.base}\`, not the base it was queued for (\`${a.queue.base}\`). A person checks that this is what was meant.` });
        return "acted";
      }
      for (const t of [...new Set([...(a.closing ?? []), ...tasksOf(a)])]) {
        try { await d.kernel.call("POST", `/v1/tasks/${t}/close`, { status: "done", body: `${pr.url} is merged.` }); } catch (e) {
          d.log("task close failed", { pr: pr.url, err: String((e as Error).message).slice(0, 200) });
          return "nothing";
        }
      }
      if (a.owner?.kind === "task") await tell(d, a, pr, `**Merged:** ${pr.url} is merged at \`${pr.head.slice(0, 12)}\`. Finish your task if this was its change.`, `merged.${pr.head.slice(0, 12)}`);
      const { closing: _, ...settled } = a;
      a = { ...settled, tasksClosed: true, counters: { ...(a.counters ?? { head: pr.head, wakes: 0, rounds: 0, ci: 0, review: 0, red: {} }), lastRound: `${pr.head}:done` } };
      d.state.put(a);
      a = await report(d, a, pr, { kind: "merged" });
    }
    return "acted";
  }
  // Assignees never stop ship (an author often assigns themselves): only a pause, a hold, a draft or the stop label do.
  if (d.paused() || a.hold || pr.state !== "open") return "stopped";
  if (pr.draft || pr.labels.includes(s.stop_label)) {
    if (a.report || a.owner?.kind !== "task") await report(d, a, pr, { kind: "paused", text: pr.draft ? "Paused while this PR is a draft." : `Paused by the \`${s.stop_label.replace(/[`\r\n]/g, "")}\` label. Remove it to let Ship continue.` });
    return "stopped";
  }

  const c = a.counters && a.counters.head === pr.head ? a.counters : { ...(a.counters ?? { rounds: 0, ci: 0, review: 0, red: {} }), head: pr.head, wakes: 0, acted: [], membersAsked: [] };
  a = { ...a, counters: c };
  if (["merge", "approve"].includes(v.do) && (c.ci || Object.keys(c.red).length)) { c.ci = 0; c.red = {}; }
  const caps = s.caps;
  const over = (n: number, cap: number | null) => cap !== null && n >= cap;
  if (v.do === "repair" && f.dirty && !f.discovered && d.gh) {
    try { f = { ...f, discovered: await discovered(d.gh, pr.repo, pr.base) }; } catch (e) { d.log("discovery failed", { repo: pr.repo, err: String((e as Error).message).slice(0, 200) }); }
  }
  const suggest = suggestLines(f.discovered, s.actions);
  const j = f.approval;
  const risk = f.risk;
  const merge = risk?.merge ?? "off";
  const save = async (f: Facts) => { d.state.put(a!); a = await report(d, a!, pr, f); };
  const hold = async (reason: string, plain: string, onChange = false) => {
    // Only an assignment ship adds is recorded as its own (a later resume removes exactly those): a self-assigned author stays.
    const assign = a!.owner?.kind === "task" || pr.authorBot || !pr.author || pr.assignees.includes(pr.author) ? [] : [pr.author];
    if (assign.length) await d.assign(pr.repo, pr.number, assign).catch((e) => d.log("assign failed", { pr: pr.url, err: String((e as Error).message).slice(0, 200) }));
    if (a!.owner?.kind === "task") await tell(d, a!, pr, `**Ship stopped on ${pr.url}** at \`${pr.head.slice(0, 12)}\`: ${reason}. A new push resumes it. Decide its next step: re-scope the task, fix the cause another way, or tell the owner.`, `hold.${pr.head.slice(0, 12)}.${c.rounds}.${c.wakes}`, true);
    a = { ...a!, hold: { kind: "stalled", reason, at: new Date().toISOString(), ...(onChange ? { onChange: true as const } : {}) }, assigned: [...new Set([...(a!.assigned ?? []), ...assign])] };
    d.log("hold", { pr: pr.url, reason });
    await save({ kind: "hold", text: plain });
    return "acted" as const;
  };
  // A fork's branch takes ship's commits only where its author allows maintainer edits (and GitHub accepts the App's write).
  const noEdits = "it needs a change on its fork's branch, and the fork doesn't allow maintainer edits: the contributor can enable \"Allow edits by maintainers\", rebase or fix it (a new commit from the contributor then needs a member to hand it off again)";
  const wake = async (kind: string, text: string) => {
    if (over(c.wakes, caps.wakes_per_head)) return hold(`woke the task ${c.wakes} times on this head (wakes_per_head)`, HOLD.cap);
    // The kernel keeps 2,000 characters of a wake.
    const guard = s.protected.length && text.includes("aidenhq ship push") ? `\nProtected paths: ${s.protected.join(", ")}.` : "";
    text = text.slice(0, 2000 - guard.length) + guard;
    if (!a!.task) a = { ...a!, task: await fileTask(d.kernel, pr, a!.generation, text) };
    else if ((await d.kernel.call("POST", "/v1/wakes", { task: a!.task, text, id: wakeKey(`${pr.repo}#${pr.number}:${kind}:${pr.head}:${c.wakes}`) }))?.closed) {
      a = { ...a!, hold: { kind: "handed_back", reason: "its task was closed", at: new Date().toISOString() } };
      await save({ kind: "hold", text: HOLD.closed });
      return "acted" as const;
    }
    c.wakes++;
    a = { ...a!, did: [...(a!.did ?? []), `${kind} at \`${pr.head.slice(0, 12)}\``] };
    return "acted" as const;
  };

  /** A lost filing's write, read back from the task's work list: its answer never named a record, but the write is there. */
  const findFiling = async (file: { head: string; at: string }): Promise<string | undefined> => {
    const writers = [a!.task, a!.holder].filter((t): t is string => Boolean(t));
    if (!writers.length) return undefined;
    try { return (await branchWrites(d.kernel, writers, a!.generation, { ...pr, head: file.head })).repair; }
    catch (e) { d.log("lost filing unread", { pr: pr.url, err: String(e instanceof Error ? e.message : e).slice(0, 200) }); return undefined; }
  };
  // A repair record unfinished, or a filing that never returned a record, past REPAIR_WAIT_MS made no progress: hold the PR for
  // a person, exactly as a failed repair does, and clear its own in-flight state so nothing waits on it again. This runs before
  // the branch-write guard: an open repair record there reads as "still writing" and would otherwise return "nothing" every pass.
  const stalled = async (): Promise<"acted" | undefined> => {
    const minutes = Math.round(REPAIR_WAIT_MS / 60_000);
    let why: string | undefined;
    const repair = a!.repair;
    if (repair?.head === pr.head) {
      if (!repair.filedAt) { a = { ...a!, repair: { ...repair, filedAt: new Date().toISOString() } }; d.state.put(a); }
      else if (Date.now() - Date.parse(repair.filedAt) >= REPAIR_WAIT_MS) {
        // A record that finished is the normal path, whatever its age: only one still counting as being written has stalled.
        let state = "unknown";
        try { state = String((await current(d.kernel, repair.record)).r.state); }
        catch (e) { d.log("repair record unread", { pr: pr.url, err: (e instanceof Error ? e.message : String(e)).slice(0, 200) }); }
        if (UNFINISHED.includes(state)) why = `its record stayed ${state}`;
      }
    }
    // A filing is timed only while the PR still needs the repair: it has no record whose state would show a live repair, and
    // one left from before the base moved is not a repair to give up on (a failed gate read of a clean branch included). A
    // record is timed whatever the gate says: its own state is the truth, and a clean read that hid a stuck job would wait forever.
    if (!f.dirty) {
      const file = a!.repairFile;
      if (file?.head === pr.head) {
        const found = s.generated?.ci ? await findFiling(file) : undefined;
        a = { ...a!, repairFile: undefined, ...(found ? { repairDone: { head: file.head, record: found, filedAt: file.at } } : {}) };
        d.state.put(a);
      }
      if (!why) return undefined;
    }
    if (!why && a!.repairFile && a!.repairFile.head === pr.head && Date.now() - Date.parse(a!.repairFile.at) >= REPAIR_WAIT_MS) {
      // The write may have landed even though its filing never answered: adopt it as the record rather than hold a live repair.
      const found = await findFiling(a!.repairFile);
      if (found) { a = { ...a!, repair: { head: a!.repairFile.head, record: found, filedAt: a!.repairFile.at }, repairFile: undefined }; d.state.put(a); return "nothing"; }
      why = "its filing returned no record";
    }
    if (!why) return undefined;
    // Under `generated.ci` the record may still land a push after this hold (a slow job, a queued check): keep it in `repairDone`
    // so a new head it makes is read against the generated-file workflow below, not taken for ordinary code. Elsewhere nothing needs it.
    a = { ...a!, repair: undefined, repairFile: undefined, ...(repair && s.generated?.ci ? { repairDone: repair } : {}), did: [...(a!.did ?? []), `ship's repair made no progress at \`${pr.head.slice(0, 12)}\``] };
    return hold(`ship's repair made no progress (${why}) for ${minutes} minutes`, HOLD.repairStalled(minutes));
  };
  const stalledFirst = await stalled();
  if (stalledFirst) return stalledFirst;

  // The adoption's own branch writes, read on a head's first round and while a wake at it is out. A push or repair still being written moves the branch more than once, so nothing is decided on its in-between heads. A fix GitHub refused (a repository rule) holds the PR with GitHub's reason, as a refused enqueue does. A failed read decides nothing this pass.
  const writers = [a.task, a.holder].filter((t): t is string => Boolean(t));
  if (writers.length && (c.wakes > 0 || !String(c.lastRound ?? "").startsWith(pr.head))) {
    let w: { writing: boolean; repair?: string; refused?: { why: string; partial: boolean } };
    try { w = await branchWrites(d.kernel, writers, a.generation, pr); }
    catch (e) { d.log("branch writes unread", { pr: pr.url, err: String((e as Error).message).slice(0, 200) }); return "nothing"; }
    // A lost filing's repair turns up here by its write: that is its record, so a hold keeps it for the generated-file wait.
    if (w.repair && a!.repairFile?.head === pr.head && !a!.repair) {
      a = { ...a!, repair: { head: pr.head, record: w.repair, filedAt: a!.repairFile.at }, repairFile: undefined };
      d.state.put(a);
    }
    if (w.writing) return "nothing";
    if (w.refused) return hold(`GitHub refused the push of ship's fix: ${w.refused.why}`, w.refused.partial ? HOLD.pushPartial : HOLD.pushRefused(w.refused.why));
  }

  if (j?.ask && risk?.approve === "on" && a.freshAsked !== pr.head) {
    try {
      await d.askFresh(pr.url, pr.head);
      a = { ...a, freshAsked: pr.head, did: [...(a.did ?? []), `asked code review for a review of \`${pr.head.slice(0, 12)}\``] };
      d.state.put(a);
    } catch (e) {
      d.log("fresh review ask failed", { pr: pr.url, err: String((e as Error).message).slice(0, 200) });
    }
  }

  /** An App approval made on an earlier head, under another policy, or where the tier's approve is no longer `on` never counts (staleApproval): its dismissal is filed first (github.approve with `dismiss`), and the next round decides again. "acted" or "nothing" while in hand, else undefined. */
  const dismissStale = async (): Promise<"acted" | "nothing" | undefined> => {
    const ap = a!.approve;
    if (!risk || !staleApproval(ap, pr.head, risk)) return undefined;
    if (ap!.dismissed) {
      const { id, r } = await current(d.kernel, ap!.dismissed);
      if (id !== ap!.dismissed) { a = { ...a!, approve: { ...ap!, dismissed: id } }; d.state.put(a); }
      if (r.state === "done") { const { approve: _, ...rest } = a!; a = { ...rest, did: [...(a!.did ?? []), `dismissed the App's earlier approval (made on another commit or under another review policy)`] } as typeof a; return "acted"; }
      if (OPEN.includes(String(r.state))) return "nothing";
      // A moved head, or a stale record the kernel couldn't file again, is filed again below against the PR as read now.
      if (!/^ship-head-moved/.test(String(r.outcome?.text ?? "")) && r.state !== "stale") {
        await hold(`dismissing the App's approval at \`${pr.head.slice(0, 12)}\` ended ${String(r.state)} (${String(r.outcome?.text ?? r.reason ?? "no reason given").slice(0, 200)})`, HOLD.failed);
        return "acted";
      }
    }
    const holder = a!.task || a!.holder ? undefined : await recordTask(d.kernel, pr, a!);
    if (holder) a = { ...a!, holder };
    const r = await fileWrite(d.kernel, { kind: "github.approve", task: a!.task ?? a!.holder, args: { repo: pr.repo, number: pr.number, head: pr.head, generation: a!.generation, base: pr.base, dismiss: true } });
    if ("wait" in r) return "nothing";
    if ("refused" in r) { await hold(`dismissing the App's approval couldn't be filed: ${r.refused}`, HOLD.failed); return "acted"; }
    a = { ...a!, approve: { ...ap!, dismissed: r.id }, did: [...(a!.did ?? []), `asked to dismiss the App's approval of \`${ap!.head.slice(0, 12)}\` (made on another commit or under another review policy)`] };
    return "acted";
  };
  const push = () => `Start from the PR's head with \`aidenhq ship checkout ${pr.url} ${pr.head}\`, commit your fix there, and push it with \`aidenhq ship push ${pr.url} ${pr.head} ${a!.generation}\`.`;
  // Behind only, under `rebase: conflict`: brought up to date only at the front of the repo's merge order; the rest wait their turn.
  if (v.do === "repair" && !f.dirty && s.rebase === "conflict" && !f.front && !f.queue) return "nothing";
  // A head with the base side of generated paths the repo's CI regenerates (`generated.ci`) isn't approved, queued or merged until that workflow's newest run on it passed (the regenerated files may not be committed yet). A newer head (the CI's regenerate commit) is a normal round. The workflow is named by file, so no other workflow's same-named job answers for it, and a skipped run is no pass. 30 minutes without that holds the PR loudly. A failed read throws: asked again next pass.
  const mergeish = ["approve", "enqueue", "merge"].includes(v.do);
  if ((mergeish || v.do === "wait") && s.generated?.ci) {
    const workflow = s.generated.ci;
    // A repair record kept after its hold (`repairDone`) is read the same way: its push may still be the head under this round,
    // and a head it made of generated files waits for the repo's workflow exactly as a completed repair's would.
    const kept = a.repair ?? a.repairDone;
    if (kept && kept.checked !== pr.head && a.ciRegen?.head !== pr.head) {
      const made = await d.kernel.call("GET", `/v1/objects?ref=${encodeURIComponent(`github:${(pr.headRepo ?? pr.repo).toLowerCase()}@${pr.head}`)}`);
      // The repair may have been filed again by the kernel (a stale close): its re-filing is the one that made the head.
      const record = made?.ours ? (await current(d.kernel, kept.record)).id : kept.record;
      const mine = !!made?.ours && String(made.record) === record;
      const rec = mine ? await d.kernel.call("GET", `/v1/writes/${record}`) : undefined;
      // The Engineer's answer to the conflict wake is its first fleet head after it; later fleet heads are ordinary fixes.
      const answer = !mine && !!made?.ours && !!kept.woke && !kept.answered;
      const took = mine ? rec?.state === "done" && /took the base side of \d+ generated file/.test(String(rec.outcome?.text ?? "")) : answer;
      const checked = { ...kept, record, checked: pr.head, ...(answer ? { answered: true } : {}) };
      a = { ...a, ...(a.repair ? { repair: checked } : { repairDone: checked }), ...(took ? { ciRegen: { head: pr.head, at: new Date().toISOString() } } : {}) };
      d.state.put(a);
    } else if (a.repairDone) {
      // Read at this head already (its `checked` is this head): nothing more the record can say about it.
      a = { ...a, repairDone: undefined };
      d.state.put(a);
    }
    if (a.ciRegen?.head === pr.head) {
      const runs = await d.gh!("GET", `/repos/${pr.repo}/actions/workflows/${workflow}/runs?head_sha=${pr.head}&per_page=20`);
      // A workflow GitHub doesn't know (renamed, deleted, misspelled) or a name that isn't a workflow file: no run will ever come.
      if (runs.status === 404 || runs.status === 403) return hold(`the repo's \`${workflow}\` workflow can't be read (${runs.status}): set \`generated.ci\` to the file in .github/workflows of the workflow that regenerates these paths`, HOLD.ciRegen(workflow));
      if (runs.status >= 300) throw new Error(`GitHub GET workflow runs: ${runs.status}`);
      const newest = ((runs.body?.workflow_runs ?? []) as { status?: string; conclusion?: string | null; run_number?: number; run_attempt?: number }[])
        .sort((x, y) => (y.run_number ?? 0) - (x.run_number ?? 0) || (y.run_attempt ?? 0) - (x.run_attempt ?? 0))[0];
      if (!(newest?.status === "completed" && newest.conclusion === "success")) {
        if (Date.now() - Date.parse(a.ciRegen.at) > 30 * 60_000) return hold(`the repo's \`${workflow}\` workflow didn't pass on ship's repair head \`${pr.head.slice(0, 12)}\` within 30 minutes (${newest ? `its newest run is ${newest.status}${newest.conclusion ? `, ${newest.conclusion}` : ""}` : "it never ran on this head"}), so its generated files may be stale`, HOLD.ciRegen(workflow));
        if (mergeish) return "nothing";
      }
    }
  }
  const stage = stageOf(v.do, f.dirty);
  const steps = stage && d.gh && (stage === "before_merge" ? merge !== "off" : s.fix.includes("conflicts")) ? s.actions[stage] ?? [] : [];
  if (stage && steps.length) {
    const r = await advance(d.gh!, pr, stage, steps, a!.action, () => (over(c.rounds, caps.rounds) ? false : (c.rounds++, true)));
    if (r.go === "capped") return hold(`${c.rounds} rounds (rounds)`, HOLD.cap);
    const changed = r.rec !== a!.action;
    a = { ...a!, ...(r.rec ? { action: r.rec } : {}), ...(r.did ? { did: [...(a!.did ?? []), r.did] } : {}) };
    if (r.go === "waiting") return "nothing";
    if (r.go === "started") { await save({ kind: stage === "conflict" ? "conflict" : "active" }); return "acted"; }
    if (r.go === "failed" && stage === "before_merge") return hold(`the repo's before_merge steps didn't pass (${a.action?.why ?? "failed"})`, HOLD.steps);
    if (changed) d.state.put(a);
  }
  // A queue branch: the removal is read here. A red required check on the merge_group run that is this PR's own is a fix_ci round.
  let qn: QueueNext | undefined, viaQueue = false;
  if (v.do === "enqueue" && merge !== "off") {
    if (a.queue?.head === pr.head) {
      const { id } = await current(d.kernel, a.queue.record);
      if (id !== a.queue.record) { a = { ...a, queue: { ...a.queue, record: id } }; d.state.put(a); }
    }
    qn = await queueNext(d.kernel, a.queue, pr, f);
    if (qn.act === "fix_ci") { v = { do: "fix_ci", why: "a required check failed on its merge queue run" }; f = { ...f, failing: qn.failing }; viaQueue = true; qn = undefined; }
  }
  // A round is a settled head: each (head, action) is taken once; a merge or a conflict's repair is followed by its record. A wait is said again when its kind changes. Review findings are keyed by digest.
  // The `title` check (title.yml) is the PR's metadata, not code: no commit turns it green, so the wake asks for the title. The test uses this head's own required reds: a check also failing on the base is pre-existing and must not hide the metadata case. Branch protection may require only `ci-required`, so `title`'s own red is read from every named check (`redChecks`). A queue run is the merge tree's: there the commit instruction stays.
  const baseRed = new Set(f.onBase ?? []);
  const headRed = [...new Set([...(f.failing ?? []), ...(f.redChecks ?? [])])];
  // The title check also fails when its own GitHub request did, on an acceptable title: retitling writes nothing, so only a title the rule rejects is a retitle.
  const titleFix = v.do === "fix_ci" && !viaQueue && headRed.includes("title") && headRed.every((n) => n === "title" || baseRed.has(n)) && pr.title !== undefined && !conventional(pr.title);
  // A title-only CI wake is its own action at the head: it fixes no commit, so a real red check at the same head is still woke for.
  // Members' comments key the fix by the ones not yet asked about: answering one of two threads wakes nobody; a new head asks again for any left.
  const open = f.memberComments ?? [];
  const fresh = open.filter((i) => !(c.membersAsked ?? []).includes(i.id));
  // A wake names the new items (every open one when none is new), at most eight conversation comments; key, text and what's recorded as asked are all this batch, so leftovers are new next pass.
  const pool = fresh.length ? fresh : open;
  const named = [...pool.filter((i) => i.kind === "thread"), ...pool.filter((i) => i.kind === "comment").slice(0, 8)];
  const reviewKey = [f.findingsKey, fresh.length ? createHash("sha256").update(named.filter((i) => fresh.includes(i)).map((i) => i.id).join(",")).digest("hex").slice(0, 12) : ""].filter(Boolean).join(":") || (open.length ? "comments" : "");
  const act = v.do === "fix_review" && reviewKey ? `fix_review:${reviewKey}`
    : v.do === "fix_ci" && titleFix ? "fix_ci:title"
    : v.do;
  const key = v.do === "wait" ? `${pr.head}:wait:${say(waitFacts(v.why)).text}` : `${pr.head}:${act}`;
  const followed = v.do === "merge" || v.do === "enqueue" || v.do === "approve" || (v.do === "repair" && f.dirty === true) || (v.do === "wait" && !!risk && staleApproval(a.approve, pr.head, risk));
  // A fix already asked for at this head is not asked again after a `wait` in between (a CI re-run with no push).
  const fix = ["fix_ci", "fix_review"].includes(v.do) || (v.do === "repair" && !f.dirty);
  if (!followed && c.lastRound === key) return "nothing";
  if (!followed && fix && (c.acted ?? []).includes(act)) { await save(v.do === "fix_review" ? { kind: "findings" } : v.do === "fix_ci" ? { kind: "fixing_ci" } : { kind: "active" }); return "nothing"; }
  const spend = () => (over(c.rounds, caps.rounds) ? hold(`${c.rounds} rounds (rounds)`, HOLD.cap) : (c.rounds++, undefined));
  let queueWait: string | undefined, updatedOnly = false, ownerWait = false, updatedWhy: string | undefined;
  const step = async (): Promise<"acted" | "nothing"> => {
    if (["fix_ci", "fix_review"].includes(v.do) || (v.do === "repair" && !f.dirty)) {
      const held = spend();
      if (held) return held;
    }
    switch (v.do) {
      case "repair": {
        if (!s.fix.includes("conflicts")) return hold("it needs a repair, and this repo's `fix` setting excludes conflicts", HOLD.settings("fix merge conflicts"));
        // A fork's branch takes ship's writes (update-branch too) only where its author allows maintainer edits.
        if (pr.fork && !pr.canModify) return hold(noEdits, HOLD.noEdits);
        if (!f.dirty) {
          // GitHub refusing the update (a rule, a permission) holds with its reason rather than asking every pass.
          try { await d.updateBranch(pr.repo, pr.number, pr.head); }
          catch (e) {
            // A refusal (a 4xx but a rate limit) holds; anything else is asked again next pass.
            const why = String((e as Error).message), status = Number(/: (\d{3})\b/.exec(why)?.[1]);
            if (status === 422 && /head.*modified|modified.*head/i.test(why)) return "nothing"; // the head moved meanwhile: the next pass reads it again
            if (status >= 400 && status < 500 && status !== 429 && !/rate limit/i.test(why)) return hold(`GitHub refused to update the branch with \`${pr.base}\`: ${why.slice(0, 200)}`, HOLD.github);
            throw e;
          }
          a = { ...a!, did: [...(a!.did ?? []), `updated the branch with \`${pr.base}\``] };
          updatedWhy = UPDATED.behind(pr.base);
          return "acted";
        }
        // A conflict: ship's repair check job (no model) first, as github's `repair` effect; the Engineer gets only what it leaves.
        // `noop`: the base tip the repair found the head merges with no conflict (GitHub's DIRTY was stale, as right after a push).
        let noop: string | undefined;
        let stale = false;
        if (a!.repair?.head === pr.head) {
          const { id, r } = await current(d.kernel, a!.repair.record);
          if (id !== a!.repair.record) { a = { ...a!, repair: { ...a!.repair, record: id } }; d.state.put(a); }
          // Past the bound a still-unfinished record was held above; under it the repair is still running, so nothing moves.
          if (UNFINISHED.includes(String(r.state))) return "nothing";
          const text = String(r.outcome?.text ?? r.reason ?? "");
          if (r.state === "done" || /^ship-head-moved/.test(text)) return "nothing";
          // Stale with no re-filing (the kernel's own was refused): filed again below against the PR as read now.
          stale = r.state === "stale";
          if (!stale && r.state !== "failed") return hold(`ship's repair was ${r.state}: ${text.slice(0, 300)}`, HOLD.repair);
          // Nothing to repair: nobody is woken, and this head and base tip aren't asked again while GitHub says DIRTY; a new head or a new tip of the default branch (the only base ship repairs) repairs again.
          noop = /^ship-noop: .* merges `[^`]*` at `([0-9a-f]{40})` with no conflict/.exec(text)?.[1];
          if (noop && (!pr.baseOid || pr.baseOid === noop)) return "nothing";
          const left = text.split("\n").filter((l) => l.startsWith("leftover: ")).length;
          // The box lacks the generator's tool: the Engineer's computer is the same image, so the PR holds, and the report suggests
          // the repo's own workflow as an `actions` step.
          const missing = /^ship-generator/.test(text) && /^toolchain missing: ([\w.+-]{1,60})/m.exec(text)?.[1];
          if (missing) return hold(`toolchain missing: ${missing} (the repair box doesn't have it): configure the repo's own regenerate workflow as an \`actions\` step for conflicts${suggest.length ? ` (${suggest[0]})` : ""}, or set \`generated.ci\` to the workflow file in which the repo's CI regenerates these paths`, HOLD.repair);
          if (/^ship-leftovers/.test(text) || /^ship-generator/.test(text)) {
            if (a!.repair.woke) return "nothing";
            a = { ...a!, repair: { ...a!.repair, woke: true } };
            return wake("repair", [
              /^ship-leftovers/.test(text)
                ? `${pr.url} conflicts with \`${pr.base}\` at head ${pr.head}, and ship's repair left ${left} conflict(s) no generator rewrites (its outcome is on record ${a!.repair!.record}).`
                : `${pr.url} conflicts with \`${pr.base}\` at head ${pr.head}, and ship's repair stopped on a generator (its outcome is on record ${a!.repair!.record}).`,
              s.generated?.ci
                ? `Resolve it as the \`ship\` skill says: merge \`origin/${pr.base}\` in, resolve, take the base side of the generated files (${s.generated.globs.map((g) => `\`${g}\``).join(", ") || "none listed"}) and don't regenerate them: the repo's CI does, in its \`${s.generated.ci}\` workflow. One commit.`
                : `Resolve it as the \`ship\` skill says: merge \`origin/${pr.base}\` in, resolve, regenerate the generated files, one commit.`,
              push(),
            ].join("\n"));
          }
          // A run that didn't finish (nothing kept) is asked for once more at this head; anything else holds with its reason.
          if (!stale && !noop && (!/^ship-repair:/.test(text) || a!.repair.retried)) return hold(`ship's repair couldn't write the branch: ${text.split("\n")[0]!.slice(0, 300)}`, HOLD.repair);
        }
        // A no-op at a base that has since moved is a fresh repair, not a retry.
        // Filed again for a stale one keeps its attempt: a stale close is no try of its own.
        const retry = a!.repair?.head === pr.head && !noop && (stale ? a!.repair.retried === true : true);
        const held = spend();
        if (held) return held;
        const holder = a!.task || a!.holder ? undefined : await recordTask(d.kernel, pr, a!);
        if (holder) a = { ...a!, holder };
        const r = await fileWrite(d.kernel, { kind: "github.repair", task: a!.task ?? a!.holder, args: { repo: pr.repo, number: pr.number, head: pr.head, generation: a!.generation, base: pr.base, plan: repairPlan(s, f.discovered), ...(retry ? { attempt: 2 } : {}) } });
        // A wait spends no round, but it is still a filing in flight: a lost answer that never becomes a record holds the PR
        // after the same bound, rather than being retried silently for a day.
        if ("wait" in r) {
          c.rounds--;
          if (a!.repairFile?.head !== pr.head) { a = { ...a!, repairFile: { head: pr.head, at: new Date().toISOString() } }; d.state.put(a); }
          return "nothing";
        }
        if ("refused" in r) return hold(`ship's repair couldn't be filed: ${r.refused}`, HOLD.repair);
        const filedAt = new Date().toISOString();
        a = { ...a!, repair: { head: pr.head, record: r.id, filedAt, ...(retry ? { retried: true } : {}) }, repairFile: undefined, did: [...(a!.did ?? []), `ran the repair (merge \`${pr.base}\`, regenerate) at \`${pr.head.slice(0, 12)}\``] };
        return "acted";
      }
      case "fix_ci": {
        if (!s.fix.includes("ci")) return hold("a required check is red, and this repo's `fix` setting excludes CI", HOLD.settings("fix CI"));
        // A title edit doesn't touch the fork's branch, so a fork the fleet can't push to (the title is the base repo's) gets the
        // same wake the base repo's PR does.
        if (!titleFix && pr.fork && !pr.canModify) return hold(noEdits, HOLD.noEdits);
        // Red while behind a green base: perhaps only the base moved. GitHub updates the branch once at this head before any wake;
        // a refusal has spent its round and the fix follows.
        if (!titleFix && f.behindGreen && c.updated !== pr.head) {
          c.updated = pr.head;
          try {
            await d.updateBranch(pr.repo, pr.number, pr.head);
            a = { ...a!, did: [...(a!.did ?? []), `updated the branch with \`${pr.base}\` (red while behind it)`] };
            updatedOnly = true;
            updatedWhy = UPDATED.red(pr.base);
            return "acted";
          } catch (e) { d.log("update-branch refused", { pr: pr.url, err: String((e as Error).message).slice(0, 200) }); }
        }
        const failing = f.failing ?? [];
        const onBase = new Set(f.onBase ?? []);
        const own = failing.filter((n) => !onBase.has(n));
        // Failing on the target branch too: likely pre-existing; the Engineer judges it with evidence, spending no CI round. Neither does a title-only wake (a real code failure at the same head still has its rounds).
        if (own.length && !titleFix) {
          for (const n of own) c.red[n] = [...new Set([...(c.red[n] ?? []), pr.head])];
          const repeat = own.find((n) => over(c.red[n]!.length, caps.same_check_heads));
          if (repeat) return hold(`required check \`${repeat}\` failed on ${c.red[repeat]!.length} heads (same_check_heads)`, HOLD.cap);
          if (over(c.ci, caps.ci_rounds)) return hold(`${c.ci} CI fix rounds (ci_rounds)`, HOLD.cap);
          c.ci++;
        }
        return wake("fix_ci", [
          `${pr.url}: required checks are red at head ${pr.head}: ${(titleFix ? [...new Set([...failing, ...(f.redChecks ?? [])])] : failing).map((n) => `\`${n}\``).join(", ") || "(see the PR's checks)"}.`,
          viaQueue ? "They passed on the PR's head but failed on the merge queue's run for it (the `merge_group` run): read that run's logs, the failure is in the PR merged onto the base." : "",
          onBase.size ? `These fail on \`${pr.base}\`'s latest run too: ${[...onBase].map((n) => `\`${n}\``).join(", ")}. If the failure is the same there, it is pre-existing: say so on the task with the run you compared, and change nothing for it.` : "",
          ...(titleFix ? [
            "The red check is the PR's Conventional Commit title (the `title` check), which no commit can fix: a title edit re-runs it in place.",
            `Fix the title with \`aidenhq ship title ${pr.url} ${pr.head} ${a!.generation} "<type>(<scope>): <summary>"\` (types: feat, fix, docs, chore, test, refactor, perf, ci, build, style, revert), giving the title that describes this PR. Change nothing in the code for it: a check, test or lint rule stays as strict as you found it.`,
          ] : [
            "Fix what this PR broke as the `ship` skill says: one commit, never weaken a check.",
            push(),
          ]),
        ].filter(Boolean).join("\n"));
      }
      case "fix_review": {
        if (!s.fix.includes("review")) return hold("review findings are open, and this repo's `fix` setting excludes review", HOLD.settings("fix review findings"));
        // Answering a comment needs no push: only a fork with nothing open to answer needs its edits (replies go on without them).
        const replyOnly = pr.fork && !pr.canModify;
        if (replyOnly && !f.memberComments?.length) return hold(noEdits, HOLD.noEdits);
        // How many review and fix cycles a PR gets is code review's (its push_rounds): ship fixes what each review finds.
        c.review++;
        const threads = named.filter((i) => i.kind === "thread"), comments = named.filter((i) => i.kind === "comment");
        const did = await wake("fix_review", [
          open.length && !f.findingsKey && v.why !== "changes are requested on it"
            ? `${pr.url}: members have open review comments at head ${pr.head}. Verify each as the \`ship\` skill says: fix the real ones in one commit, decline the rest with evidence.`
            // A red review with no open findings is one that couldn't run or wasn't posted (the status's words are GitHub's text: never passed on).
            : !f.findingsKey && v.why?.startsWith("code review: ")
              ? `${pr.url}: code review's required check \`aidenhq/review\` is red at head ${pr.head} with no finding open: its review failed, wasn't posted or was skipped. \`gh pr checks\` shows why; then comment \`aiden review\` on the pull request to run it again, or fix what stopped it (the install's spend limit is the owner's).`
              : `${pr.url}: code review has open important findings (or changes requested) at head ${pr.head}. Verify each as the \`ship\` skill says: fix the real ones in one commit, decline the rest with evidence through code_review_resolve.`,
          // Authors and places only (a path is the PR's own text: bounded to plain path characters): the comments' own text is untrusted
          // and the wake keeps 2,000 characters.
          threads.length ? `Open review threads (read them with github_pr_threads): ${threads.slice(0, 8).map((t) => `${(t.path ?? "?").replace(/[^\w./@+-]/g, "?").slice(0, 80)}:${t.line ?? "?"} by ${t.author.replace(/[^\w-]/g, "?").slice(0, 40)}`).join("; ")}${threads.length > 8 ? `; and ${threads.length - 8} more` : ""}.` : "",
          comments.length ? `Conversation comments (github_issue_read), by id: ${comments.map((x) => `${x.id.replace("comment:", "")} (${x.author.replace(/[^\w-]/g, "?").slice(0, 40)})`).join(", ")}: act on those that ask for a change, and answer them all in one comment that names each id.` : "",
          replyOnly ? "This fork takes no pushes from ship: answer each comment on GitHub; one that needs a change is declined, saying the fork allows no maintainer edits." : push(),
        ].filter(Boolean).join("\n"));
        if (open.length && !a!.hold) { c.membersAsked = open.filter((i) => named.includes(i) || (c.membersAsked ?? []).includes(i.id)).map((i) => i.id); c.acted = [...(c.acted ?? []), "fix_review:comments", ...(f.findingsKey ? [`fix_review:${f.findingsKey}`] : [])]; }
        return did;
      }
      case "merge": {
        if (merge === "off") return "nothing";
        const dismissing = await dismissStale();
        if (dismissing) return dismissing;
        if (a!.merge?.head === pr.head) {
          const { id, r } = await current(d.kernel, a!.merge.record);
          if (id !== a!.merge.record) { a = { ...a!, merge: { ...a!.merge, record: id } }; d.state.put(a); }
          if (OPEN.includes(String(r.state))) { if (r.state === "owner") ownerWait = true; return "nothing"; }
          // A veto (the AI reviewer's or the owner's) is final for this head: never asked again.
          if (r.state === "rejected") return hold(`the merge at \`${pr.head.slice(0, 12)}\` was rejected (${String(r.reason ?? "no reason given").slice(0, 200)})`, HOLD.failed);
          const text = String(r.outcome?.text ?? r.reason ?? r.state);
          if (/^ship-head-moved/.test(text)) return "nothing";
          // Ended by a pause or a stop (the adoption moved on): filed again now that it is worked again. Anything else didn't land:
          // the PR holds (its owner told, the outcome on the record), never filed again at this head; a new head resumes it.
          // A merge that ended on a red review is filed again once the review at this head is green (`aiden review` needs no push).
          // A stale one the kernel couldn't file again is filed again against the PR as read now.
          if (r.state !== "stale" && !/adoption ended or moved on|^ship-generation|ship-tier-pending|code review: /.test(text)) return hold(`ship's merge at \`${pr.head.slice(0, 12)}\` ended ${String(r.state)}; its outcome is on record ${a!.merge.record}`, HOLD.failed);
        }
        const attempt = a!.merge?.head === pr.head ? a!.merge.attempt + 1 : 1;
        const holder = a!.task || a!.holder ? undefined : await recordTask(d.kernel, pr, a!);
        if (holder) a = { ...a!, holder };
        const r = await fileWrite(d.kernel, { kind: "github.merge", task: a!.task ?? a!.holder, args: { prs: [{ repo: pr.repo, number: pr.number, head: pr.head, base: pr.base }], generation: a!.generation, attempt } });
        if ("wait" in r) return "nothing";
        // The kernel refused to file it (its policy, a closed task): that is the owner's to decide.
        if ("refused" in r) return hold(`ship's merge couldn't be filed: ${r.refused}`, HOLD.failed);
        a = { ...a!, merge: { head: pr.head, attempt, record: r.id }, did: [...(a!.did ?? []), `asked to merge at \`${pr.head.slice(0, 12)}\` (attempt ${attempt})`] };
        return "acted";
      }
      case "enqueue": {
        const q = qn;
        if (q?.act === "nothing" && q.owner) ownerWait = true;
        if (!q || q.act === "nothing") return "nothing";
        const dismissing = await dismissStale();
        if (dismissing) return dismissing;
        if (q.act === "hold") return hold(q.why, q.refused ? HOLD.refused(q.refused) : HOLD.failed);
        if (q.act === "wait") { queueWait = q.why; return "nothing"; }
        // Asking again after a wait (pending async request, unread gate) spends no repair round and is never capped: nothing was attempted and refused. A real re-enqueue spends one.
        if (q.attempt > 1 && !q.pending) {
          if (over(c.rounds, caps.rounds)) return hold(`${c.rounds} rounds (rounds)`, HOLD.cap);
          c.rounds++;
        }
        const holder = a!.task || a!.holder ? undefined : await recordTask(d.kernel, pr, a!);
        if (holder) a = { ...a!, holder };
        const r = await fileWrite(d.kernel, { kind: "github.enqueue", task: a!.task ?? a!.holder, args: { repo: pr.repo, number: pr.number, head: pr.head, base: pr.base, generation: a!.generation, attempt: q.attempt } });
        if ("wait" in r) { if (q.attempt > 1 && !q.pending) c.rounds--; return "nothing"; } // a wait spends no round
        if ("refused" in r) return hold(`ship's enqueue couldn't be filed: ${r.refused}`, HOLD.failed);
        a = { ...a!, queue: { head: pr.head, base: pr.base, attempt: q.attempt, record: r.id, ...(q.retried ? { retried: true } : {}) }, did: [...(a!.did ?? []), `${q.retried ? "queued again" : "asked to queue"} at \`${pr.head.slice(0, 12)}\` (attempt ${q.attempt})`] };
        return "acted";
      }
      case "approve": {
        // Gated in code by the repo's `approve` and the evidence at this head, whatever decide was told.
        // A dismissal in hand is reconciled first: once it is done GitHub asks for an approval again, and this round files it.
        const dismissing = await dismissStale();
        if (dismissing) return dismissing;
        if (risk?.approve !== "on" || !j?.ok) return "nothing";
        // No App that may approve it (github refuses at planning or at the effect): a person's approval is what it waits for, said once.
        const NO_APP = /ship-no-app|approval needs a person/;
        const person = (text: string) => {
          a = { ...a!, approve: { head: pr.head, attempt: a!.approve?.attempt ?? 1, record: a!.approve?.record ?? "", why: text.slice(0, 300) }, did: [...(a!.did ?? []), `the App can't approve at \`${pr.head.slice(0, 12)}\` (${text.slice(0, 200)}): a person approves it`] };
          return "acted" as const;
        };
        if (a!.approve?.head === pr.head) {
          if (a!.approve.why) return "nothing";
          const { id, r } = await current(d.kernel, a!.approve.record);
          if (id !== a!.approve.record) { a = { ...a!, approve: { ...a!.approve, record: id } }; d.state.put(a); }
          if (r.state === "owner") ownerWait = true;
          if (r.state !== "done" && OPEN.includes(String(r.state))) return "nothing";
          // A completed approval the gate doesn't count at this head (one made before its review id was recorded) is asked for once
          // more: the new one is recorded and counts. Only once: a renewed one that still doesn't count waits.
          if (r.state === "done" && a!.approve.attempt > 1) return "nothing";
          const text = String(r.outcome?.text ?? r.reason ?? "");
          if (/^ship-head-moved/.test(text)) return "nothing";
          if (NO_APP.test(text)) return person(text);
          if (r.state === "rejected") return hold(`the approval at \`${pr.head.slice(0, 12)}\` was rejected (${text.slice(0, 200) || "no reason given"})`, HOLD.failed);
          if (over(c.rounds, caps.rounds)) return hold(`${c.rounds} rounds (rounds)`, HOLD.cap);
          c.rounds++;
        }
        const attempt = a!.approve?.head === pr.head ? a!.approve.attempt + 1 : 1;
        const holder = a!.task || a!.holder ? undefined : await recordTask(d.kernel, pr, a!);
        if (holder) a = { ...a!, holder };
        const r = await fileWrite(d.kernel, { kind: "github.approve", task: a!.task ?? a!.holder, args: { repo: pr.repo, number: pr.number, head: pr.head, generation: a!.generation, base: pr.base, ...(risk?.policy ? { policy: risk.policy } : {}) } });
        if ("wait" in r) { if (attempt > 1) c.rounds--; return "nothing"; } // a wait spends no round
        if ("refused" in r) return NO_APP.test(r.refused) ? person(r.refused) : hold(`ship's approval couldn't be filed: ${r.refused}`, HOLD.failed);
        a = { ...a!, approve: { head: pr.head, attempt, record: r.id, ...(risk?.policy ? { policy: risk.policy } : {}) }, did: [...(a!.did ?? []), `asked the App to approve \`${pr.head.slice(0, 12)}\` (${j.why})`] };
        return "acted";
      }
      case "stall":
        return hold(v.why ?? "stalled", HOLD.stall, f.decided === true);
      default: {
        const dismissing = await dismissStale();
        return dismissing ?? "nothing";
      }
    }
  };
  const did = await step();
  if (did === "acted" && fix && !updatedOnly) c.acted = [...(c.acted ?? []), act];
  if (a!.hold) return "acted";
  // Not repeated: a merge already asked for at this head (until its record ends); a queue wait (own marker); a branch update alone (its own marker, so a head still red next pass is asked to be fixed).
  const marker = ownerWait ? `${key}:owner` : queueWait ? `${key}:wait` : updatedOnly ? `${key}:updated` : key;
  if (did === "nothing" && c.lastRound === marker) return did;
  c.lastRound = marker;
  const person = risk?.state !== "pending" && merge === "off";
  const facts: Facts = ownerWait ? { kind: "owner_card" } : queueWait ? { kind: "requeue" } : v.do === "merge" || v.do === "enqueue" ? { kind: person ? "person_merge" : "active" } : v.do === "approve" ? { kind: a!.approve?.why ? "approval" : "active" } : v.do === "wait" ? waitFacts(v.why) : v.do === "fix_review" ? { kind: "findings" } : v.do === "repair" && f.dirty ? { kind: "conflict" } : v.do === "fix_ci" && !updatedOnly ? { kind: "fixing_ci" } : { kind: "active" };
  await save(updatedWhy && facts.kind === "active" ? { kind: "active", text: updatedWhy } : facts);
  return did;
}

export async function retryReport(d: RoundDeps, a: Kept, pr: PrView): Promise<Kept> {
  const stale = a.reportStale;
  if (!stale) return a;
  // At any head: the comment (or its edit) may have landed, and a later round that has nothing new to say would never reconcile it.
  return report(d, a, pr, stale.facts);
}

/** Tells a task-owned PR's task (a wake; `asker`: whoever asked for the task, on a hold). Throws when the kernel didn't take the wake, so the next pass tells again; a refusal (task gone) is final and only logged. */
export async function tell(d: Pick<RoundDeps, "kernel" | "log">, a: Kept, pr: PrView, text: string, what: string, asker = false) {
  if (a.owner?.kind !== "task") return;
  // The notice's own key: a retry of a wake whose answer was lost posts nothing twice.
  const id = wakeKey(`${pr.repo}#${pr.number}:${what}`);
  try { await d.kernel.call("POST", "/v1/wakes", { task: a.owner.task, text: text.slice(0, 2000), id, ...(asker ? { to: "asker" } : {}) }); }
  catch (e) {
    const status = (e as { status?: number }).status;
    if (status === undefined || status >= 500) throw e;
    d.log("tell refused", { pr: pr.url, status, err: String((e as Error).message).slice(0, 200) });
  }
}

const wakeKey = (identity: string) => `ship.${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;

/** Says what a person must act on, or acknowledges a member's hand-off, in a new comment on the PR each time the status changes (never an edit; an unchanged status posts nothing; a lost answer is found again by the sequence marker, so a retry never makes a second). Answers the adoption with the comment's id and count in it so a later save can't drop them. A task's PR gets one only for what a person must do; a PR nobody must act on gets none unless its hand-off was explicit. */
export async function report(d: RoundDeps, a: Kept, pr: PrView, f: Facts): Promise<Kept> {
  const s = say(f);
  // A task's PR is its task's to hear about (a wake); a comment only for what a person must do. Any other PR shows its status as it
  // changes, waits included, so nobody reads a quiet PR as stuck (a merge is never the first news).
  if (a.owner?.kind === "task" && !a.report && !s.act) return a;
  const text = a.report || s.act || f.kind !== "merged" ? s.text : undefined;
  // The acknowledgement is said once, at hand-off: a later round with nothing of its own to say leaves the last status standing (a retry of an acknowledgement that failed is not one).
  const ackAgain = f.kind === "active" && f.text === undefined && !!a.report && !a.reportStale && !a.pending;
  const { reportStale: stale, ...kept } = a;
  if (!text || ackAgain || (a.report && a.said === text)) {
    if (stale) d.state.put(kept);
    return stale ? kept : a;
  }
  try {
    const seq = nextSeq(a, text);
    // What the last comment says is unknown from here until the post is saved: a stop in between never lets a return to the earlier words be skipped as already said.
    const { said: _s, ...unsaid } = kept;
    d.state.put({ ...unsaid, pending: { seq, text } });
    const id = await d.comment(pr.repo, pr.number, renderReport(text, seq), seq);
    const { pending: _p, ...clean } = kept;
    const next = { ...clean, report: id, posts: seq, said: text };
    d.state.put(next);
    return next;
  } catch (e) {
    d.log("report failed", { pr: pr.url, err: String((e as Error).message).slice(0, 200) });
    // What the comment says is unknown now (the write may have landed): the next write is never skipped as already said.
    const { said: _, ...unsure } = a;
    const next = { ...unsure, pending: { seq: nextSeq(a, text), text }, reportStale: { head: pr.head, facts: f } };
    d.state.put(next);
    return next;
  }
}
