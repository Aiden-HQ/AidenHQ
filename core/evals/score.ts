import { z } from "zod";
import { agentKey, type EvalCase, type Store } from "./cases.ts";
import type { AidenReplay, CaseRun, IntakeReplay, TaskState } from "./tape.ts";

// References, scores and verdicts. Pure. The thresholds are fixed before any run: change one only in a reviewed PR that
// says why. [R:core.evals-on-recorded-tasks]

const COVERAGE_MIN = 0.8;
const NOISE_MAX = 0.05;
const AIDEN_SHARE_MIN = 0.5;
const DELEGATION_MIN = 0.9;
const MIN_INTAKE_ITEMS = 300;
const MIN_AIDEN_RUNS = 100;
export const MIN_DAYS = 2;
export const CORRECTION_DAYS = 2; // 48 hours: Intake's own correction rule
const CANCEL_MS = 48 * 3_600_000;

export const LABELS = ["nothing", "owner", "agent", "alert", "note"] as const;
export type Label = (typeof LABELS)[number];
const isLabel = (s: string): s is Label => LABELS.some((l) => l === s);

export type ItemRef = { item: string; conv: string; key?: string; day: string; run: string; today: Label; reference: Label; corrected: boolean };

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const RuleRec = z.looseObject({ kind: z.literal("rule"), origin: z.string(), action: z.string(), key: z.string().nullable() });
const MarkerRec = z.looseObject({ kind: z.literal("marker"), conv: z.string(), task: z.union([z.string(), z.number()]) });
const TaskRec = z.looseObject({ kind: z.literal("task"), task: z.union([z.string(), z.number()]), created_at: z.union([z.string(), z.number()]).optional() });
const TaskOutcome = z.looseObject({ status: z.string().nullish(), last_changed_by: z.string().nullish(), last_changed_at: z.union([z.string(), z.number()]).nullish() });
const ms = (v: string | number | null | undefined) => (typeof v === "number" ? v : v ? Date.parse(v) : Number.NaN);
// An owner rule's action as the outcome it asks for (intake rules.ts): `leave` and `drop` file nothing.
function ruleLabel(action: string): Label | undefined {
  if (action === "drop" || action === "leave") return "nothing";
  if (action === "note") return "note";
  if (action === "route:owner") return "owner";
  if (action.startsWith("route:")) return "agent";
  return undefined;
}

// The owner's board account changed it; an agent's changes are `agent:<key>`.
const byOwner = (by: string | null | undefined) => !!by && /^(account|user):/.test(by);

/**
 * Each judged item's reference: the owner's correction within 48 hours when one exists (an owner rule on its key; an
 * Intake-filed task for its conversation the owner cancelled within 48 h), else today's recorded decision. An item counts
 * only once its 48-hour window has closed in the store.
 */
export function intakeReferences(cases: readonly EvalCase[], outcomes: Store["outcomes"]): { items: ItemRef[]; open: number } {
  const newest = outcomes.reduce((d, o) => (o.day > d ? o.day : d), "");
  const items: ItemRef[] = [];
  let open = 0;
  for (const c of cases) {
    if (c.reference.kind !== "intake") continue;
    const convOf = new Map((c.inputs[0]?.items ?? []).map((b) => [b.item, b.conv]));
    for (const d of c.reference.decisions) {
      if (!isLabel(d.outcome)) continue;
      if (!newest || addDays(c.day, CORRECTION_DAYS) > newest) {
        open++;
        continue;
      }
      const conv = convOf.get(d.item) ?? "";
      // The window by the records' own times where they carry one (a rule's `at`, a task's change), else by capture day.
      const end = c.at + CORRECTION_DAYS * 86_400_000;
      const inWindow = (t: number, day: string) => (Number.isFinite(t) ? t > c.at && t <= end : day >= c.day && day <= addDays(c.day, CORRECTION_DAYS));
      const window = outcomes.filter((o) => o.day >= c.day && o.day <= addDays(c.day, CORRECTION_DAYS + 1));
      let reference: Label = d.outcome;
      let corrected = false;
      for (const o of window) {
        const rule = RuleRec.safeParse(o.o);
        if (rule.success && rule.data.origin === "owner" && d.key && rule.data.key === d.key && inWindow(ms(o.o.at), o.day)) {
          const to = ruleLabel(rule.data.action);
          if (to) {
            corrected = to !== d.outcome || corrected;
            reference = to;
          }
        }
      }
      if (d.outcome === "owner") {
        const tasks = new Set(window.flatMap((o) => (MarkerRec.safeParse(o.o).data?.conv === conv ? [String(MarkerRec.parse(o.o).task)] : [])));
        for (const o of window) {
          const t = TaskRec.safeParse(o.o);
          if (!t.success || !tasks.has(String(t.data.task))) continue;
          const parsed = TaskOutcome.safeParse(o.expected);
          if (!parsed.success) continue;
          const e = parsed.data;
          if (e.status === "cancelled" && byOwner(e.last_changed_by) && inWindow(ms(e.last_changed_at), o.day) && ms(e.last_changed_at) - ms(t.data.created_at) <= CANCEL_MS) {
            reference = "nothing";
            corrected = true;
          }
        }
      }
      items.push({ item: d.item, conv, ...(d.key ? { key: d.key } : {}), day: c.day, run: c.id, today: d.outcome, reference, corrected });
    }
  }
  return { items, open };
}

/** The conversations whose reference closed their task on evidence: Intake marked the task it filed done. */
export function closedOnEvidence(outcomes: Store["outcomes"], agent: string): Set<string> {
  const convOf = new Map<string, string>();
  for (const o of outcomes) {
    const m = MarkerRec.safeParse(o.o);
    if (m.success) convOf.set(String(m.data.task), m.data.conv);
  }
  const out = new Set<string>();
  for (const o of outcomes) {
    const t = TaskRec.safeParse(o.o);
    const e = TaskOutcome.safeParse(o.expected);
    if (t.success && e.success && e.data.status === "done" && e.data.last_changed_by === `agent:${agent}`) {
      const conv = convOf.get(String(t.data.task));
      if (conv) out.add(conv);
    }
  }
  return out;
}

const Decide = z.object({ decisions: z.array(z.looseObject({ item: z.string(), outcome: z.string(), agent: z.string().optional(), task: z.union([z.string(), z.number()]).optional() })) });
type NewDecision = { outcome: string; agent?: string; task?: number };

/** The new loop's decision per item, from the `intake.intake_decide` writes it made (a later one wins). */
function decisionsOf(run: CaseRun): Map<string, NewDecision> {
  const out = new Map<string, NewDecision>();
  for (const w of run.writes) {
    if (w.connection !== "intake" || w.tool !== "intake_decide") continue;
    const p = Decide.safeParse(w.args);
    if (!p.success) continue;
    for (const d of p.data.decisions) {
      const task = Number(String(d.task ?? "").replace(/^#/, ""));
      out.set(d.item, { outcome: d.outcome, ...(d.agent ? { agent: d.agent } : {}), ...(Number.isFinite(task) && task > 0 ? { task } : {}) });
    }
  }
  return out;
}

// A marker carries a conversation when it names that id as a whole token (`source:<conv>`, `<conv>`), never a longer id.
const carries = (t: TaskState, conv: string) => {
  if (!conv) return false;
  const token = new RegExp(`(^|[^A-Za-z0-9_.-])${conv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_.-])`);
  return t.markers.some((m) => token.test(m));
};

/**
 * Whether a decision's effect is in the task state its own run left (the decision plus its effect is the outcome): a named
 * task must be that conversation's, a note must add a comment in this run, and each alert decision needs its own alert.
 */
export function effectHolds(d: NewDecision, state: IntakeReplay, on: { conv: string; run: string; intakeAgent: string; alertsClaimed?: number }): boolean {
  const { conv, run, intakeAgent, alertsClaimed = 1 } = on;
  const i = state.runs.findIndex((r) => r.id === run);
  const now = state.after[run] ?? state.tasks;
  const prevRun = i > 0 ? state.runs[i - 1]?.id : undefined;
  const prev = prevRun ? (state.after[prevRun] ?? []) : state.start;
  const mine = now.filter((t) => carries(t, conv) && (d.task === undefined || t.number === d.task));
  switch (d.outcome) {
    case "owner":
      return mine.some((t) => t.assignee === "owner");
    case "agent":
      return mine.some((t) => t.assignee !== "owner" && t.assignee !== intakeAgent && (!d.agent || t.assignee === agentKey(d.agent)));
    case "note":
      return mine.some((t) => t.comments > (prev.find((p) => p.number === t.number)?.comments ?? 0));
    case "alert":
      return (state.alerts.find((a) => a.run === run)?.n ?? 0) >= alertsClaimed;
    case "nothing":
      return !now.some((t) => carries(t, conv) && t.run === run);
    default:
      return false;
  }
}

/** The new outcome of each item: its decision when the effect holds, else `missing` (no decision) or `unbacked`. */
export function outcomes(items: readonly ItemRef[], state: IntakeReplay, intakeAgent: string): Map<string, string> {
  const byRun = new Map(state.runs.map((r) => [r.id, decisionsOf(r)]));
  const out = new Map<string, string>();
  for (const it of items) {
    const ds = byRun.get(it.run);
    const d = ds?.get(it.item);
    const alerts = [...(ds?.values() ?? [])].filter((x) => x.outcome === "alert").length;
    out.set(it.item, !d ? "missing" : effectHolds(d, state, { conv: it.conv, run: it.run, intakeAgent, alertsClaimed: alerts }) ? d.outcome : "unbacked");
  }
  return out;
}

/** Items whose backed new outcome differs from an uncorrected reference: the blind judge rules on these. */
export function toJudge(items: readonly ItemRef[], got: ReadonlyMap<string, string>): ItemRef[] {
  // A missing or unbacked decision is a miss, never a judged alternative.
  return items.filter((it) => {
    const g = got.get(it.item) ?? "missing";
    return !it.corrected && g !== it.reference && isLabel(g);
  });
}

export type Verdict = { verdict: "pass" | "fail" | "insufficient"; failed: string[] };

export type IntakeScore = Verdict & {
  items: number;
  corrected: number;
  today_accuracy: number;
  new_accuracy: number;
  agree: number;
  judged_equal: number;
  noise: number;
  duplicates: number;
  owner_misassigned: number;
  evidence_closed: { reference: number; new: number };
  urgent_recall: { today: number; new: number; n: number };
};

export function scoreIntake(o: {
  items: readonly ItemRef[];
  run1: ReadonlyMap<string, string>;
  run2: ReadonlyMap<string, string>;
  // Item → whether the judge ruled the new decision as good as or better than today's.
  judged: ReadonlyMap<string, boolean>;
  state: IntakeReplay;
  closed: ReadonlySet<string>;
  coverage: number;
  days: number;
}): IntakeScore {
  const n = o.items.length;
  const corrected = o.items.filter((i) => i.corrected).length;
  const agree = o.items.filter((i) => o.run1.get(i.item) === i.reference).length;
  const judgedEqual = o.items.filter((i) => !i.corrected && o.run1.get(i.item) !== i.reference && o.judged.get(i.item) === true).length;
  const noise = n ? o.items.filter((i) => o.run1.get(i.item) !== o.run2.get(i.item)).length / n : 0;
  const convs = new Set(o.items.map((i) => i.conv).filter(Boolean));
  const duplicates = [...convs].filter((c) => o.state.tasks.filter((t) => carries(t, c)).length > 1).length;
  const ownerTasks = new Set(o.state.runs.flatMap((r) => [...decisionsOf(r).values()].flatMap((d) => (d.outcome === "owner" && d.task ? [d.task] : []))));
  const ownerMisassigned = o.state.tasks.filter((t) => ownerTasks.has(t.number) && t.assignee !== "owner").length;
  const closedNew = [...o.closed].filter((c) => convs.has(c) && o.state.tasks.some((t) => carries(t, c) && t.status === "done")).length;
  const closedRef = [...o.closed].filter((c) => convs.has(c)).length;
  const urgent = o.items.filter((i) => i.reference === "alert");
  const recall = (pick: (i: ItemRef) => boolean) => (urgent.length ? urgent.filter(pick).length / urgent.length : 1);
  const today = n ? 1 - corrected / n : 0;
  const now = n ? (agree + judgedEqual) / n : 0;
  const s = {
    items: n,
    corrected,
    today_accuracy: today,
    new_accuracy: now,
    agree,
    judged_equal: judgedEqual,
    noise,
    duplicates,
    owner_misassigned: ownerMisassigned,
    evidence_closed: { reference: closedRef, new: closedNew },
    urgent_recall: { today: recall((i) => i.today === "alert"), new: recall((i) => o.run1.get(i.item) === "alert"), n: urgent.length },
  };
  const failed = [
    ...(now < today ? ["accuracy"] : []),
    ...(noise > NOISE_MAX ? ["noise"] : []),
    ...(duplicates > 0 ? ["duplicates"] : []),
    ...(ownerMisassigned > 0 ? ["owner_assignee"] : []),
    ...(closedNew < closedRef ? ["closed_on_evidence"] : []),
    ...(s.urgent_recall.new < s.urgent_recall.today ? ["urgent_recall"] : []),
    ...(o.coverage < COVERAGE_MIN ? ["coverage"] : []),
  ];
  const small = n < MIN_INTAKE_ITEMS || o.days < MIN_DAYS;
  return { ...s, verdict: failed.length ? "fail" : small ? "insufficient" : "pass", failed: small ? [...failed, "size"] : failed };
}

export type JudgeVerdict = { winner: "new" | "today" | "tie" };
export type AidenScore = Verdict & { runs: number; wins: number; ties: number; losses: number; share: number; delegation: { today: number; matched: number; rate: number } };

export function scoreAiden(o: { cases: readonly EvalCase[]; runs: readonly AidenReplay[]; verdicts: ReadonlyMap<string, JudgeVerdict>; coverage: number; days: number }): AidenScore {
  const judged = o.runs.filter((r) => o.verdicts.has(r.id));
  const count = (w: JudgeVerdict["winner"]) => judged.filter((r) => o.verdicts.get(r.id)?.winner === w).length;
  const wins = count("new");
  const ties = count("tie");
  const share = judged.length ? (wins + ties / 2) / judged.length : 0;
  const byId = new Map(o.cases.map((c) => [c.id, c]));
  const delegating = o.runs.filter((r) => {
    const ref = byId.get(r.id)?.reference;
    return ref?.kind === "aiden" && ref.delegated.length > 0;
  });
  const matched = delegating.filter((r) => {
    const ref = byId.get(r.id)?.reference;
    const got = new Set(r.delegated.map(agentKey));
    return ref?.kind === "aiden" && ref.delegated.every((k) => got.has(agentKey(k)));
  }).length;
  const rate = delegating.length ? matched / delegating.length : 1;
  const failed = [...(share < AIDEN_SHARE_MIN ? ["judge_share"] : []), ...(rate < DELEGATION_MIN ? ["delegation"] : []), ...(o.coverage < COVERAGE_MIN ? ["coverage"] : [])];
  const small = judged.length < MIN_AIDEN_RUNS || o.days < MIN_DAYS;
  return {
    runs: judged.length,
    wins,
    ties,
    losses: count("today"),
    share,
    delegation: { today: delegating.length, matched, rate },
    verdict: failed.length ? "fail" : small ? "insufficient" : "pass",
    failed: small ? [...failed, "size"] : failed,
  };
}
