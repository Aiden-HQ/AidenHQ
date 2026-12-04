// The Library's install: the plan comes from the kernel
// (settings-change.ts libraryPlan), the board files the owner's install of it as his settings change, and once that apply has
// landed resumes exactly the installed module's routines, once (one click means on; a later Pause is the owner's and stands).
// Each install is kept under `library-install:<entry>` in the board store, so a retry or a second click returns the same change,
// and a board that restarted mid-apply still resumes. Compile starts every third-party routine paused: this resume is the only
// thing that turns such an install on.
import type { Store } from "./store.js";
import type { Records } from "./records.js";
import { stageOf, type InstallChange } from "./settings-change.js";
import { setRoutinePaused } from "./fleet.js";

export type InstallState = { state: "review" | "applying" | "active" | "failed"; identifier: string; error?: string };
type Filed = { identifier: string; record: string; tier: number; state: string; task: string };
/** `task`: its settings task, kept before the kernel is asked, so a lost answer is read from the task's own records. */
/** `resave`: an update of a module already installed (its source saved again): its routines stay as the owner left them. */
type Kept = { at: number; task?: string; identifier?: string; change?: Filed; resumed?: boolean; resave?: boolean };
type Row = { name: string; marketplace?: string; enabled?: boolean; routines?: string[] };
type Routine = { id: string; status?: string; triggers?: { id?: string; kind?: string; enabled?: boolean; cronExpression?: string; timezone?: string }[] };

const KEY = "library-install:";
/** A filing with no change after this long never got one (a lost answer): the owner may install again. */
const UNFILED_MS = 10 * 60_000;
/** Another board process is filing this entry's install right now: try again shortly. */
export class InstallBusy extends Error {}

export function createLibrary(d: {
  store: Store;
  records: Pick<Records, "list">;
  /** The board's settings-change filing (app.ts fileSettingsChange) of one install change. */
  file: (change: InstallChange, onTask: (task: { id: string; identifier: string }) => void) => Promise<Filed>;
  /** Refuses (throws) an entry that can't be installed now, e.g. a required need not connected: asked only before a new filing. */
  ready: (entry: string) => Promise<void>;
  catalog: () => Row[];
  routineKeys: () => Record<string, string>;
  pc: { routine(id: string): Promise<Routine>; request: Parameters<typeof setRoutinePaused>[0]["request"] };
  log: { info(o: object, m: string): void; warn(o: object, m: string): void };
  now?: () => number;
}) {
  const now = d.now ?? Date.now;
  const kept = (entry: string): Kept | undefined => { try { return JSON.parse(d.store.meta(KEY + entry) ?? "") as Kept; } catch { return undefined; } };
  const keep = (entry: string, k: Kept) => d.store.setMeta(KEY + entry, JSON.stringify(k));
  const inflight = new Map<string, Promise<Filed>>();
  const rowOf = (entry: string) => { const [name, mkt = "aidenhq"] = entry.split("@") as [string, string?]; return d.catalog().find((m) => m.name === name && (m.marketplace ?? "aidenhq") === mkt); };
  const onNow = (entry: string) => Boolean(rowOf(entry)?.enabled);

  async function stateOf(k: Kept): Promise<Omit<InstallState, "identifier"> & { stage?: string }> {
    if (k.resumed) return { state: "active" };
    const task = k.change?.task ?? k.task;
    if (!task) return { state: now() - k.at > UNFILED_MS ? "failed" : "review", ...(now() - k.at > UNFILED_MS ? { error: "The install's filing never answered. Install again." } : {}) };
    // stageOf reads a task with no apply record after its grace period as failed (a lost filing), so a retry can file again.
    // ignore: an unreadable record list reads as no record
    const s = stageOf("todo", await d.records.list("recent", { task, limit: 50, strict: true }).catch(() => undefined), new Date(k.at).toISOString());
    if (s.stage === "applied") return { state: "applying", stage: "applied" };
    if (s.stage === "applying") return { state: "applying" };
    if (s.stage === "failed" || s.stage === "rejected" || s.stage === "closed") return { state: "failed", ...(s.detail ? { error: s.detail } : {}) };
    return { state: "review" };
  }

  /**
   * The owner's install of a plan he read (digest). One per entry: a second click or a retry while one is in flight or filed and
   * not failed answers with that one's change; the reservation is made before anything is awaited.
   */
  async function install(entry: string, digest: string, settings?: InstallChange["settings"]): Promise<{ change: Filed }> {
    const running = inflight.get(entry);
    if (running) return { change: await running };
    let was = kept(entry);
    // An install that went live is over: installing again (after it was turned off, or updating a marketplace module with
    // services, which the kernel plans for an installed one) files a new one. On now, whatever an earlier try left: an update.
    const resave = onNow(entry);
    if (was?.resumed) (d.store.delMeta(KEY + entry), (was = undefined));
    if (was?.change && (await stateOf(was)).state !== "failed") return { change: was.change };
    // Filed, its answer lost: the same task (its records say how it went), never a second filing.
    if (was && !was.change && (await stateOf(was)).state !== "failed") {
      if (was.task) return { change: { identifier: was.identifier ?? "", task: was.task, record: "", tier: 0, state: "unknown" } };
      throw new InstallBusy(`${entry} is already being installed`);
    }
    if (inflight.get(entry)) return { change: await inflight.get(entry)! };
    const at = now();
    // Readiness is asked inside the reservation, so a second click while it runs waits on this one instead of filing again.
    const p = (async () => {
      await d.ready(entry);
      keep(entry, { at, ...(resave ? { resave } : {}) });
      return d.file({ kind: "install", entry, digest, ...(settings && Object.keys(settings).length ? { settings } : {}) }, (t) => keep(entry, { at, task: t.id, identifier: t.identifier, ...(resave ? { resave } : {}) }));
    })();
    inflight.set(entry, p);
    try {
      const change = await p;
      keep(entry, { at, task: change.task, identifier: change.identifier, change, ...(resave ? { resave } : {}) });
      return { change };
    } catch (e) {
      // Refused (a moved plan, the kernel's no), or a confirmed retryable no-write (an apply mid-flight, `retry_after_s`): nothing
      // was filed, so the entry is free again. Any other failure may have filed it: the reservation stands until it ages out.
      const { status, retry_after_s: retry } = e as { status?: number; retry_after_s?: number };
      if (retry !== undefined || (status !== undefined && status < 500)) d.store.delMeta(KEY + entry);
      throw e;
    } finally {
      inflight.delete(entry);
    }
  }

  /** Each entry's install as the Library shows it (only entries installed from the Library). */
  async function states(): Promise<Record<string, InstallState>> {
    const out: Record<string, InstallState> = {};
    for (const [key, value] of d.store.metaWithPrefix(KEY)) {
      let k: Kept;
      try { k = JSON.parse(value); } catch { continue; }
      // An install that went live and was turned off since is over: the entry installs again from its plan.
      if (k.resumed && !onNow(key.slice(KEY.length))) continue;
      const { stage: _s, ...s } = await stateOf(k);
      out[key.slice(KEY.length)] = { ...s, identifier: k.change?.identifier ?? k.identifier ?? "" };
    }
    return out;
  }

  /**
   * Once an install's apply has landed: its module's routines resumed (only paused ones), then the install is active once
   * Paperclip has every one of them active. Never again after that. A routine setup hasn't made yet waits for the next pass.
   */
  async function reconcile(): Promise<void> {
    for (const [key, value] of d.store.metaWithPrefix(KEY)) {
      const entry = key.slice(KEY.length);
      let k: Kept;
      try { k = JSON.parse(value); } catch { continue; }
      if (k.resumed || !(k.change?.task ?? k.task) || (await stateOf(k)).stage !== "applied") continue;
      const row = rowOf(entry);
      if (!row?.enabled) continue; // the board's config isn't the applied one yet
      // An update: nothing to turn on, and a routine the owner paused stays paused.
      if (k.resave) { keep(entry, { ...k, resumed: true }); continue; }
      const ids = (row.routines ?? []).map((r) => Object.entries(d.routineKeys()).find(([, key]) => key === r)?.[0]);
      if (ids.some((id) => !id)) continue;
      let all = true;
      for (const id of ids as string[]) {
        // ignore: an unreadable routine counts as not active
        const r = await d.pc.routine(id).catch(() => undefined);
        if (!r) { all = false; continue; }
        if (r.status === "paused") await setRoutinePaused(d.pc, r as never, false);
        // ignore: an unreadable routine counts as not active
        if ((await d.pc.routine(id).catch(() => undefined))?.status !== "active") all = false;
      }
      if (!all) continue;
      keep(entry, { ...k, resumed: true });
      d.log.info({ entry, routines: ids.length }, "library install active");
    }
  }

  return { install, states, reconcile };
}
export type Library = ReturnType<typeof createLibrary>;
