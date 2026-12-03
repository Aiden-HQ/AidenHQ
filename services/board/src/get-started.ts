// Home's Get started card and Tips (the board's only onboarding): what is left is derived from the instance's own state, never
// stored (a model connected, the recommended teammate started, the owner's channel set). Only the
// owner's choices are kept: items skipped, the card dismissed, the start asked for, and the tips hidden or dismissed. An install
// that finished the old onboarding (the marker file, or the meta row it set) has no card.
import { existsSync } from "node:fs";
import { z } from "zod";
import { AccountError, type AccountSession, type KernelAuth } from "./kernel-auth.js";
import type { SetupRoute } from "./setup-flows.js";
import type { Store } from "./store.js";
import type { HireRow, TrialState } from "./teammates.js";

export const STEPS = ["model", "teammate", "reach"] as const;
export type StepId = (typeof STEPS)[number];
export type StepState = "todo" | "done" | "skipped";
/** The model step can't be skipped: nothing a model does works without it. */
const SKIPPABLE: readonly StepId[] = ["teammate", "reach"];

/** What an account chose on Home, the only thing stored. */
export interface Saved {
  skipped: StepId[];
  dismissed: boolean;
  /** The recommended teammate's ref once the owner pressed Start: the first look runs when its module, connections and a model are ready. */
  wanted?: string;
  tips: { hidden: boolean; dismissed: string[] };
}
const EMPTY: Saved = { skipped: [], dismissed: false, tips: { hidden: false, dismissed: [] } };

/** The live state each step is derived from. */
export interface Facts {
  model: { ready: boolean; state: "ready" | "quota" | "auth" };
  /** The recommended teammate (null: none to offer) and whether its start ran. */
  teammate: { row: HireRow; started: boolean; look: TrialState } | null;
  /** notify_transports: the owner's own choice is in instance.yaml. */
  reach: { set: boolean; transports: string[] };
}

export interface GetStarted {
  /** The owner's card: open while a step waits, "done" once none does (a summary with Dismiss), "hidden" after Dismiss. */
  phase: "open" | "done" | "hidden";
  steps: { id: StepId; state: StepState }[];
  model: Facts["model"];
  teammate: null | { row: HireRow; wanted: boolean; started: boolean; look: TrialState };
  reach: Facts["reach"];
  tips: Saved["tips"];
}

export function derive(facts: Facts, saved: Saved, legacyFinished: boolean): GetStarted {
  const done: Record<StepId, boolean> = { model: facts.model.ready, teammate: facts.teammate?.started ?? true, reach: facts.reach.set };
  const steps = STEPS.filter((id) => id !== "teammate" || facts.teammate).map((id) => ({ id, state: (done[id] ? "done" : saved.skipped.includes(id) && SKIPPABLE.includes(id) ? "skipped" : "todo") as StepState }));
  const phase = legacyFinished || saved.dismissed ? "hidden" : steps.some((s) => s.state === "todo") ? "open" : "done";
  const t = facts.teammate;
  return {
    phase,
    steps,
    model: facts.model,
    teammate: t ? { row: t.row, wanted: saved.wanted === t.row.ref && !t.started, started: t.started, look: t.look } : null,
    reach: facts.reach,
    // An install that finished the old onboarding has had its tour.
    tips: { ...saved.tips, hidden: saved.tips.hidden || legacyFinished },
  };
}

const KEY = (account: string) => `get-started:${account}`;
const TIP = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
const Act = z.discriminatedUnion("action", [
  z.object({ action: z.literal("skip"), step: z.enum(["teammate", "reach"]), skipped: z.boolean().default(true) }).strict(),
  z.object({ action: z.literal("dismiss") }).strict(),
  z.object({ action: z.literal("start"), ref: z.string().max(200) }).strict(),
  z.object({ action: z.literal("tip"), id: TIP }).strict(),
  z.object({ action: z.literal("tips"), hidden: z.boolean() }).strict(),
]);

export interface GetStartedDeps {
  accounts: Pick<KernelAuth, "modelReady">;
  store: Store;
  /** The marker file an install that finished the old onboarding carries (data/board/welcome-sent). */
  marker: string;
  teammates: { recommended: (prefer?: string) => Promise<HireRow | null>; startedOf: (ref: string) => boolean; lookOf: (row: HireRow) => Promise<TrialState>; runStart: (row: HireRow) => Promise<unknown>; afterSetup: () => Promise<void> };
  /** The compiled `notify_transports` setting. */
  reach: () => { value: unknown; set: boolean } | undefined;
}

/** The old onboarding's finish, as a row in the board's store: an install that has it shows no card. */
export const LEGACY_FINISHED = "welcome_finished";

export function getStartedRoutes(d: GetStartedDeps): { routes: SetupRoute[]; dispatch: () => Promise<void> } {
  const read = (account: string): Saved => {
    try {
      const j = JSON.parse(d.store.meta(KEY(account)) ?? "null") as Partial<Saved> | null;
      return { ...EMPTY, ...j, tips: { ...EMPTY.tips, ...j?.tips } };
    } catch {
      return EMPTY;
    }
  };
  const write = (account: string, s: Saved) => d.store.setMeta(KEY(account), JSON.stringify(s));
  const legacy = () => Boolean(d.store.meta(LEGACY_FINISHED)) || existsSync(d.marker);

  async function state(who: AccountSession): Promise<GetStarted | null> {
    // Only the owner is walked through setup (saving a secret and pairing are the owner's).
    if (!who.account.owner) return null;
    const saved = read(who.account.id);
    const [model, row] = await Promise.all([
      d.accounts.modelReady(),
      // The teammate the owner pressed Start on stays the one offered, whatever turning its module on does to the ranking.
      d.teammates.recommended(saved.wanted),
    ]);
    const reach = d.reach();
    const transports = Array.isArray(reach?.value) ? (reach!.value as unknown[]).filter((x): x is string => typeof x === "string") : [];
    const started = row ? d.teammates.startedOf(row.ref) : false;
    const facts: Facts = {
      model: { ready: model.ready, state: model.model_state },
      teammate: row ? { row, started, look: started ? await d.teammates.lookOf(row) : "none" } : null,
      reach: { set: Boolean(reach?.set), transports },
    };
    return derive(facts, saved, legacy());
  }

  /** The starts the owner asked for, run once everything they wait on is ready: the module on, its connections done, a model connected;
   * and once the owner finished onboarding, the routines that run after setup.
   * Needs no session (the board's key reads the model), so it runs from a timer, whether or not Home is open. */
  async function dispatch(): Promise<void> {
    const saved = d.store.metaWithPrefix("get-started:").flatMap(([, v]) => { try { return [JSON.parse(v) as Partial<Saved>]; } catch { return []; } });
    const wanted = saved.map((s) => s.wanted).filter((x): x is string => Boolean(x));
    const finished = saved.some((s) => s.dismissed);
    if ((!wanted.length && !finished) || !(await d.accounts.modelReady()).ready) return;
    // Onboarding finished: the routines that run once after setup (Aiden's first brief).
    if (finished) await d.teammates.afterSetup();
    for (const ref of new Set(wanted)) {
      const row = await d.teammates.recommended(ref);
      if (row && row.ref === ref && row.onTeam && !row.connections.length && !d.teammates.startedOf(ref)) await d.teammates.runStart(row);
    }
  }

  const routes: SetupRoute[] = [
    {
      method: "GET",
      path: /^\/api\/get-started$/,
      handle: async (_m, _b, who) => ({ getStarted: await state(who) }),
    },
    {
      method: "POST",
      path: /^\/api\/get-started$/,
      handle: async (_m, body, who) => {
        if (!who.account.owner) throw new AccountError(403, "only the owner sets up the instance");
        const a = Act.safeParse(body);
        if (!a.success) throw new AccountError(400, "send {action: skip | dismiss | start | tip | tips, …}");
        const act = a.data;
        const row = act.action === "start" ? await d.teammates.recommended() : null;
        // Read after every await: another choice made meanwhile is not written back over.
        const s = read(who.account.id);
        if (act.action === "skip") {
          s.skipped = act.skipped ? [...new Set([...s.skipped, act.step])] : s.skipped.filter((x) => x !== act.step);
          // A skipped start is not run later by the timer.
          if (act.skipped && act.step === "teammate") delete s.wanted;
        }
        else if (act.action === "dismiss") s.dismissed = true;
        else if (act.action === "start") {
          if (!row || row.ref !== act.ref) throw new AccountError(400, "that isn't the teammate to start");
          s.wanted = row.ref;
          s.skipped = s.skipped.filter((x) => x !== "teammate");
        } else if (act.action === "tip") s.tips.dismissed = [...new Set([...s.tips.dismissed, act.id])].slice(-20);
        else s.tips.hidden = act.hidden;
        write(who.account.id, s);
        return { ok: true };
      },
    },
  ];
  return { routes, dispatch };
}
