// The scheduler tick (main.ts, every 60 s, one at a time):
//   1. reconcile the passes holding their app's slot: a closed task or one past PASS_MS frees it once its job has ended (a finished run stays `done`, else `stopped` for a Stop or `failed: <why>`); a live job keeps it busy; a filing whose answer was lost is filed again (one task per source);
//   2. read the kernel event log (module.yaml `subscribes:`) page by page until it is drained: apps-platform's `app.deployed` and the github feed's `push` (default branch) start a pass of each `after-deploy` app they name; a deploy that met a running pass is kept in the store (owed) and gets its pass once that one ends;
//   3. start the next pass of each `always` app with none running.
// Every start goes through passes.ts startPass (one pass per app, none past the day cap). A 24/7 app rests for the rest of the owner's day after a Stop or FAILED_MAX failed passes, so a pass that dies at once can't refile every minute.
import { PASS_MS, ownerDayStart, passSource, type App, type Passes } from "./passes.ts";
import type { Store } from "./store.ts";

const FILING_MS = 2 * 60_000;
export const FAILED_MAX = 3;

export type FeedEvent = { seq: number; kind: string; resource: string; data?: Record<string, unknown> };
export type FeedPage = { events: FeedEvent[]; next: number; gap?: boolean; more?: boolean };

export interface ScheduleDeps {
  store: Store;
  passes: Passes;
  apps: () => App[];
  kernel: {
    openTasks: (prefix: string) => Promise<{ id: string; source: string }[]>;
    taskWork: (task: string) => Promise<{ status: string | null; live: boolean }>;
    closeTask: (task: string, body: string) => Promise<void>;
  };
  feed: (connection: "apps" | "github", after?: number) => Promise<FeedPage>;
  now?: () => number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}

export function createScheduler(d: ScheduleDeps) {
  const now = d.now ?? Date.now, log = d.log ?? (() => {});
  /** Each feed's cursor in this process (code-review's way): the first read takes the kernel's acknowledged position, so a restart reads on from there. */
  const cursors: Partial<Record<"apps" | "github", number>> = {};
  const off = new Set<string>();

  async function reconcile() {
    const runs = d.store.holding();
    if (!runs.length) return;
    let open: Map<string, string>;
    try { open = new Map((await d.kernel.openTasks("design:pass:")).map((t) => [t.source, t.id])); } catch (e) { return log("WARNING: the pass tasks weren't listed; reconcile waits", { err: String((e as Error).message).slice(0, 200) }); }
    const openIds = new Set(open.values());
    for (const r of runs) {
      const age = now() - Date.parse(r.started), overdue = age > PASS_MS;
      const task = r.task;
      try {
        if (!task) {
          // A filing whose answer was lost (a restart, a timeout, a kernel down). Once the pass is stopped or past its time, or its
          // app's limits were lowered since, it never goes ahead: with no task made it ends here; a task the lost filing did make is
          // bound (filing under its source returns it) and closed, and the bound path below frees the app once its job has ended.
          if (age < FILING_MS) continue;
          const made = open.get(`${passSource(r.app!)}${r.id}`), a = d.passes.app(r.app!);
          const why = r.stopping || overdue ? "" : a ? await d.passes.limits(r, a) : "";
          if (!made) {
            if (r.stopping || overdue) d.store.endPass(r.id, r.stopping ? "stopped" : "failed", r.stopping ? "stopped by the owner" : "its task was never filed");
            else await d.passes.file(r, true);
            continue;
          }
          if (r.stopping || overdue || why) {
            // Bound to the listed task as it is (never filed again), then closed: the bound path closes a stopped or overdue pass's
            // task again if this close is lost, and frees the app once the kernel saw it closed and no job of it lives.
            d.store.bindPass(r.id, made, r.agent, `${passSource(r.app!)}${r.id}`);
            await d.kernel.closeTask(made, r.stopping ? `Stopped before it was bound (design run ${r.id}).` : `Not run: ${why || `past ${PASS_MS / 3_600_000} hours`} (design run ${r.id}).`);
          } else await d.passes.file(r);
          continue;
        }
        if (openIds.has(task)) {
          if (r.stopping || overdue) await d.kernel.closeTask(task, r.stopping ? `Stopped from the UI testing page (design run ${r.id}).` : `The pass ran past ${PASS_MS / 3_600_000} hours (design run ${r.id}).`);
          continue;
        }
        // Not listed open: the slot is freed only when the kernel saw the task closed (or the pass is past its time) and no job of it
        // lives. A pass that finished its run keeps `done`.
        const w = await d.kernel.taskWork(task);
        if (w.live || !(["done", "cancelled"].includes(String(w.status)) || overdue)) continue;
        if (r.stopping) d.store.endPass(r.id, "stopped", "stopped by the owner");
        else d.store.endPass(r.id, "failed", overdue ? `it ran past ${PASS_MS / 3_600_000} hours` : `its task was ${w.status === "done" ? "finished" : "cancelled"} before design_run_finish`);
      } catch (e) { log("WARNING: a pass wasn't reconciled; the next tick tries again", { run: r.id, err: String((e as Error).message).slice(0, 200) }); }
    }
  }

  /** One feed drained: each page's events are handled (and any owed review stored) before the cursor moves past it, so a failed read or handler leaves them for the next tick. A feed this install lacks is skipped. */
  async function feed(connection: "apps" | "github", kind: string, match: (a: App, resource: string) => boolean) {
    if (off.has(connection)) return;
    try {
      let more = true;
      while (more) {
        const page = await d.feed(connection, cursors[connection]);
        more = !!page.more;
        if (cursors[connection] === undefined) { cursors[connection] = page.next; continue; }
        if (page.gap) log("WARNING: the event log has a gap; missed deploys start no pass", { connection });
        await deployed(connection, page.events, kind, match);
        cursors[connection] = page.next;
      }
    } catch (e) {
      if ((e as { status?: number }).status === 403) { off.add(connection); return log("no event feed on this install", { connection }); }
      log("WARNING: an event feed wasn't read; the next tick tries again", { connection, err: String((e as Error).message).slice(0, 200) });
    }
  }

  /** Each deploy event starts its app's pass once, by app and revision (the log's seq): one that met a running pass (it may have captured the old version) is stored as owed, so the cursor moves on and a restart still reviews it. */
  async function deployed(connection: string, events: FeedEvent[], kind: string, match: (a: App, resource: string) => boolean) {
    const thisPage = new Map<string, boolean>(); // deploys of one app on one page are one review: they all predate the pass it starts
    for (const e of events) {
      if (e.kind !== kind) continue;
      for (const a of d.apps()) {
        if (a.schedule !== "after-deploy" || !match(a, e.resource.toLowerCase())) continue;
        const revision = `${connection}:${e.seq}`;
        if (d.store.deploy(a.name, revision)) continue;
        if (thisPage.has(a.name)) { d.store.noteDeploy(a.name, revision, thisPage.get(a.name)!); continue; }
        const r = await d.passes.startPass(a.name, "deploy");
        log("deploy pass", { app: a.name, ...("refused" in r ? { refused: r.refused } : { run: r.run }) });
        // A transient failure keeps the feed's cursor: the next tick reads this deploy again.
        if ("retry" in r && r.retry) throw new Error(`${a.name}'s deploy pass wasn't started: ${r.refused}`);
        const owed = "refused" in r && r.refused === "already running";
        thisPage.set(a.name, owed);
        d.store.noteDeploy(a.name, revision, owed);
      }
    }
  }

  async function deploys() {
    for (const name of d.store.owedApps()) {
      if (d.store.active(name)) continue;
      if (d.apps().find((a) => a.name === name)?.schedule !== "after-deploy") { d.store.settleOwed(name); continue; }
      const r = await d.passes.startPass(name, "deploy");
      log("deploy pass (after the running one)", { app: name, ...("refused" in r ? { refused: r.refused } : { run: r.run }) });
      if (!("retry" in r && r.retry) && !("refused" in r && r.refused === "already running")) d.store.settleOwed(name);
    }
    // No after-deploy app: neither feed has anyone to start. The cursors reset, so the first read once one exists takes the kernel's
    // position rather than replaying every deploy since the last one left.
    if (!d.apps().some((a) => a.schedule === "after-deploy")) { delete cursors.apps; delete cursors.github; return; }
    await feed("apps", "app.deployed", (a, res) => a.name === res);
    await feed("github", "push", (a, res) => a.repo?.toLowerCase() === res);
  }

  async function always() {
    const dayStart = ownerDayStart(now());
    for (const a of d.apps()) {
      if (a.schedule !== "always" || d.store.active(a.name)) continue;
      const today = d.store.passesSince(a.name, dayStart);
      if (today.some((p) => (p.stopping ?? "") >= dayStart) || today.filter((p) => p.status === "failed" && (p.ended ?? "") >= dayStart).length >= FAILED_MAX) continue;
      const r = await d.passes.startPass(a.name, "always");
      if ("run" in r) log("24/7 pass", { app: a.name, run: r.run });
    }
  }

  async function tick() {
    for (const [step, f] of [["reconcile", reconcile], ["deploys", deploys], ["always", always]] as const) {
      try { await f(); } catch (e) { log(`WARNING: ${step} failed; the next tick tries again`, { err: String((e as Error).message).slice(0, 300) }); }
    }
  }
  return { tick };
}
