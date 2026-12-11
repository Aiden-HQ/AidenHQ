import { z } from "zod";
import { fromOwner, hit, matchOf, type Ev } from "../modules/intake/src/rules.ts";
import { asEv } from "../modules/intake/src/store.ts";
import { itemKey, obKey } from "../modules/intake/src/subscriber.ts";
import { resultOf } from "./cases.ts";
import type { EvalCase } from "./cases.ts";
import type { ModuleEval, Q, Replay, TaskState, Window } from "./tape.ts";

// Intake's own eval: each item a recorded run decided is scored against today's outcome, corrected by what the owner did
// after (an owner rule on a key the item matched; an Intake task the owner cancelled within 48 h of its filing), and backed by
// the task state the replay's own Intake left: the module runs for real in the replay, so the agent's decisions file real
// tasks, notes and alerts. The thresholds are fixed before any run: change one only in a reviewed PR that says why.
// [R:core.evals-on-recorded-tasks]

const COVERAGE_MIN = 0.8;
const NOISE_MAX = 0.05;
const MIN_ITEMS = 300;
const MIN_DAYS = 2;
const CANCEL_MS = 48 * 3_600_000;
const AGENT = "inbox-agent";

/** The outcomes an item's reference can be: `waiting` and `closed` decisions are not scored as items (`skipped`). */
export const LABELS = ["nothing", "owner", "agent", "alert", "note"] as const;
export type Label = (typeof LABELS)[number];
const isLabel = (s: string): s is Label => LABELS.some((l) => l === s);
// An agent outcome is stored with its teammate (`agent:<key>`): its label is `agent`, and outcomes compare with the teammate.
const labelOf = (outcome: string): string => (outcome.startsWith("agent:") ? "agent" : outcome);

// What Intake keeps beside a run: each item the run read, with the outcome this run decided (null: it left the item undecided,
// or a later run decided it), the owner's own lines in their conversations (they make an ask answered), and the owner's
// corrections since the run: rules added after it, and Intake tasks the run's conversations got that ended cancelled.
const Item = z.object({ id: z.string(), conv: z.string(), ev: z.unknown(), hint: z.unknown(), owner: z.boolean(), position: z.string().nullable(), outcome: z.string().nullable() });
const OwnerLine = z.object({ id: z.string(), conv: z.string(), ev: z.unknown() });
const Rule = z.object({ key: z.string(), action: z.string(), at: z.number() });
// `by`: who cancelled it, from the task's cancel event; `unknown` once the log pruned it (such an item is never scored as uncorrected).
const Cancel = z.object({ task: z.number(), markers: z.array(z.string()), filed: z.number(), closed: z.number().nullable(), by: z.enum(["owner", "other", "unknown"]) });
export const Own = z.object({ items: z.array(Item), owners: z.array(OwnerLine), rules: z.array(Rule), cancels: z.array(Cancel) });
export type Own = z.infer<typeof Own>;
const ownOf = (c: EvalCase): Own | undefined => Own.safeParse(c.own).data;

const Items = z.looseObject({ items: z.array(z.looseObject({ item: z.string() })).catch([]) }).catch({ items: [] });
const Decide = z.looseObject({ decisions: z.array(z.looseObject({ item: z.string(), outcome: z.string(), agent: z.string().optional(), task: z.union([z.string(), z.number()]).optional() })).catch([]) }).catch({ decisions: [] });
const DecideAnswer = z.looseObject({ already: z.array(z.string()).catch([]), unknown: z.array(z.string()).catch([]), refused: z.array(z.looseObject({ item: z.string() })).catch([]) }).catch({ already: [], unknown: [], refused: [] });
const at = (v: unknown) => z.date().parse(v).getTime();
type Decided = z.infer<typeof Decide>["decisions"][number];

/**
 * The decisions one `intake_decide` call settled, by item: Intake keeps an item's first valid entry and answers a later one as
 * `already`, so an entry counts unless its item came back unknown or refused, or `already` with no earlier entry in the call
 * (another attempt decided it).
 */
function accepted(args: unknown, answer: unknown): Map<string, Decided> {
  const said = DecideAnswer.parse(answer);
  const out = new Map<string, Decided>();
  const no = new Set([...said.unknown, ...said.refused.map((x) => x.item)]);
  const already = new Set(said.already);
  const ds = Decide.parse(args).decisions;
  for (const d of ds) {
    if (no.has(d.item) || out.has(d.item)) continue;
    if (already.has(d.item) && ds.filter((x) => x.item === d.item).length < 2) continue;
    out.set(d.item, d);
  }
  return out;
}

async function capture(q: Q, ws: string, run: Parameters<ModuleEval["capture"]>[2]): Promise<{ own: Own; tasks: number[] }> {
  // The items the run read and decided, by its own calls; those its own decisions settled.
  const ids = new Set<string>();
  const settled = new Set<string>();
  for (const c of run.calls) {
    if (c.connection !== "intake" || c.is_error) continue;
    if (c.tool === "intake_items") {
      const r = resultOf(c.text, false, { connection: "intake", tool: c.tool, fenced: true });
      if (r.kind === "ok") for (const i of Items.parse(r.result).items) ids.add(i.item);
    }
    if (c.tool === "intake_decide") {
      for (const d of Decide.parse(c.args).decisions) ids.add(d.item);
      const r = resultOf(c.text, false, { connection: "intake", tool: c.tool, fenced: true });
      for (const item of accepted(c.args, r.kind === "ok" ? r.result : {}).keys()) settled.add(item);
    }
  }
  const rows = ids.size ? await q("select id, conv, ev, hint, owner, position, state, outcome, decided_at from mod_intake.items where id = any($1) order by seq", [[...ids]]) : [];
  const started = run.started.getTime();
  const ended = run.ended?.getTime() ?? Number.POSITIVE_INFINITY;
  const items = rows.map((r) => {
    const decided = settled.has(String(r.id)) && r.state === "decided" && r.decided_at instanceof Date && r.decided_at.getTime() >= started && r.decided_at.getTime() <= ended;
    return { id: String(r.id), conv: String(r.conv), ev: r.ev, hint: r.hint ?? null, owner: r.owner === true, position: typeof r.position === "string" ? r.position : null, outcome: decided && typeof r.outcome === "string" ? r.outcome : null };
  });
  const convs = [...new Set(items.map((i) => i.conv))];
  const evs = items.flatMap((i) => asEv(i.ev) ?? []);
  const owners = convs.length
    ? (await q("select id, conv, ev from mod_intake.items where conv = any($1) and not (id = any($2)) and at <= $3 order by seq limit 1000", [convs, [...ids], run.ended ?? new Date()])).flatMap((r) => {
        const ev = asEv(r.ev);
        return ev && fromOwner(ev) ? [{ id: String(r.id), conv: String(r.conv), ev: r.ev }] : [];
      })
    : [];
  const rules = (await q("select key, action, at from mod_intake.rules where origin = 'owner' and key is not null and at > $1 order by at, id", [run.started])).map((r) => ({ key: String(r.key), action: String(r.action), at: at(r.at) }));
  const sources = convs.map((c) => `source:${c}`);
  const cancels = sources.length
    ? (
        await q(
          `select t.number, t.created_at, t.closed_at,
                  array(select m.marker from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id order by m.marker) as markers,
                  (select e.actor from events.log e where e.workspace_id = t.workspace_id and e.task_id = t.id and e.kind = 'task.cancelled' order by e.position desc limit 1) as actor
           from core.tasks t
           where t.workspace_id = $1 and t.status = 'cancelled' and t.created_at >= $2
             and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.filer = 'intake' and m.role = 'owner')
             and exists (select 1 from core.task_markers m where m.workspace_id = t.workspace_id and m.task_id = t.id and m.marker = any($3))`,
          [ws, run.started, sources],
        )
      ).map((r) => {
        const actor = z.looseObject({ kind: z.string() }).nullable().catch(null).parse(r.actor ?? null);
        return { task: Number(r.number), markers: z.array(z.string()).parse(r.markers), filed: at(r.created_at), closed: r.closed_at instanceof Date ? r.closed_at.getTime() : null, by: !actor ? ("unknown" as const) : actor.kind === "user" ? ("owner" as const) : ("other" as const) };
      })
    : [];
  // The owner's lines Intake held by the run's end only: a later reply is the owner's feedback, never something the run saw.
  // The tasks the run found through Intake's reads (its items' open tasks, the chat's and channel's, what their people already
  // owe), as they stood when it began: Intake reads them from the core, so the replay holds them.
  const finding = [...new Set(evs.flatMap((e) => [`chat:${e.connection}:${e.resource}`, `channel:${e.connection}:${e.resource}`]))];
  const parties = [...new Set(evs.flatMap((e) => [e.author, ...(e.parties ?? [])]).filter((p): p is string => typeof p === "string" && p.length > 0))];
  const tasks = convs.length
    ? (
        await q(
          `select distinct t.number from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
           where t.workspace_id = $1 and t.created_at < $2
             and (m.marker = any($3) or ((t.closed_at is null or t.closed_at >= $2) and (m.marker = any($4) or (m.filer is not null and m.evidence->'counterparty'->>'address' = any($5)))))
           order by t.number desc limit 200`,
          [ws, run.started, sources, finding, parties],
        )
      ).map((r) => Number(r.number))
    : [];
  return { own: { items, owners, rules, cancels }, tasks };
}

/** The run's items as it found them, claimed for it; the owner's own lines in their conversations as Intake held them. */
async function seed(q: Q, c: EvalCase): Promise<void> {
  const own = ownOf(c);
  if (!own) return;
  // An item an earlier case left undecided is no longer this run's: only the case's own items are claimed for it.
  await q("update mod_intake.items set claim = null, claim_until = null, reader = null, reader_fence = null, next_at = null where state = 'queued' and not (id = any($1))", [own.items.map((i) => i.id)]);
  for (const i of own.owners) await q("insert into mod_intake.items (id, conv, ev, state) values ($1, $2, $3, 'decided') on conflict (id) do nothing", [i.id, i.conv, JSON.stringify(i.ev)]);
  for (const i of own.items) {
    await q(
      `insert into mod_intake.items (id, conv, ev, hint, owner, position, state, claim, claim_until) values ($1, $2, $3, $4, $5, $6, 'queued', 'eval', 'infinity')
       on conflict (id) do update set conv = excluded.conv, ev = excluded.ev, hint = excluded.hint, owner = excluded.owner, position = excluded.position, state = 'queued', outcome = null, decided_at = null,
         claim = 'eval', claim_until = 'infinity', reader = null, reader_fence = null, next_at = null, filings = '[]', fails = 0`,
      [i.id, i.conv, JSON.stringify(i.ev), i.hint === null ? null : JSON.stringify(i.hint), i.owner, i.position],
    );
  }
}

/** Intake owes nothing: no filing waits for the dispatcher, no label clear is owed. */
async function idle(q: Q): Promise<boolean> {
  const [r] = await q("select (select count(*) from mod_intake.items where state <> 'queued' and next_at is not null) + (select count(*) from mod_intake.label_clears) as n");
  return Number(r?.n ?? 1) === 0;
}

/** Each of the case's items as the replay's Intake holds it after the case: its outcome, or null while it waits. */
async function observe(q: Q, c: EvalCase): Promise<Record<string, string | null>> {
  const own = ownOf(c);
  if (!own?.items.length) return {};
  const rows = await q("select id, state, outcome from mod_intake.items where id = any($1)", [own.items.map((i) => i.id)]);
  return Object.fromEntries(rows.map((r) => [String(r.id), r.state === "decided" && typeof r.outcome === "string" ? r.outcome : null]));
}

// `today` and `reference`: the outcome, a teammate's with its key (`agent:<key>`).
type ItemRef = { key: string; item: string; conv: string; ev: Ev; day: string; run: string; today: string; reference: string; corrected: boolean };

// An owner rule's action as the outcome it asks for (Intake's rules.ts): `leave` and `drop` file nothing.
function ruleLabel(action: string): string | undefined {
  if (action === "drop" || action === "leave") return "nothing";
  if (action === "note") return "note";
  if (action === "route:owner") return "owner";
  if (action.startsWith("route:")) return `agent:${action.slice("route:".length)}`;
  return undefined;
}

/**
 * Each scored item's reference: today's outcome, overridden by the owner's correction found in the capture, with no waiting
 * period (an owner rule on a key the item matched, the latest standing; an Intake task for its conversation the owner
 * cancelled within 48 h of its filing). An item whose task ended cancelled by an unknown hand (the log pruned the cancel) is
 * not scored (`uncertain`); one decided `waiting` or `closed` is not an item outcome (`skipped`).
 */
function intakeReferences(cases: readonly EvalCase[]): { items: ItemRef[]; skipped: number; uncertain: number } {
  const items: ItemRef[] = [];
  let skipped = 0;
  let uncertain = 0;
  for (const c of cases) {
    const own = ownOf(c);
    for (const it of own?.items ?? []) {
      if (it.outcome === null) continue;
      const today = it.outcome;
      const ev = asEv(it.ev);
      if (!isLabel(labelOf(today)) || !ev) {
        skipped++;
        continue;
      }
      let reference = today;
      for (const r of own?.rules ?? []) {
        if (r.at <= c.at || !hit(matchOf(r.key), ev)) continue;
        const to = ruleLabel(r.action);
        if (!to) continue;
        reference = to;
      }
      let corrected = reference !== today;
      let unsure = false;
      if (today === "owner") {
        for (const x of own?.cancels ?? []) {
          // The task Intake filed for this item (under the item's own key), never another ask of its conversation.
          if (!x.markers.includes(itemKey(it.id)) || x.filed < c.at) continue;
          if (x.by === "unknown") unsure = true;
          else if (x.by === "owner" && x.closed !== null && x.closed - x.filed <= CANCEL_MS) {
            reference = "nothing";
            corrected = true;
          }
        }
      }
      if (unsure && !corrected) {
        uncertain++;
        continue;
      }
      items.push({ key: `${c.id}\0${it.id}`, item: it.id, conv: it.conv, ev, day: c.day, run: c.id, today, reference, corrected });
    }
  }
  return { items, skipped, uncertain };
}

/** The conversations whose reference closed their task on evidence: the run decided `closed` on one of their items. */
function closedOnEvidence(cases: readonly EvalCase[]): Set<string> {
  return new Set(cases.flatMap((c) => (ownOf(c)?.items ?? []).flatMap((i) => (i.outcome === "closed" ? [i.conv] : []))));
}

type Detail = { agent?: string; task?: number };
/** What the replay's run said with each outcome it decided (its teammate, a note's task), from its `intake_decide` writes: the last such. */
function detailsOf(run: Replay | undefined): Map<string, Map<string, Detail>> {
  const out = new Map<string, Map<string, Detail>>();
  for (const w of run?.writes ?? []) {
    if (w.connection !== "intake" || w.tool !== "intake_decide") continue;
    for (const d of accepted(w.args, w.result ?? {}).values()) {
      const task = Number(String(d.task ?? "").replace(/^#/, ""));
      const label = d.outcome === "agent" && d.agent ? `agent:${d.agent}` : d.outcome;
      const m = out.get(d.item) ?? new Map<string, Detail>();
      m.set(label, { ...(d.agent ? { agent: d.agent } : {}), ...(Number.isFinite(task) && task > 0 ? { task } : {}) });
      out.set(d.item, m);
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
// The keys of an item's waiting obligations, `<prefix><n>`.
const obPrefix = (item: string) => obKey(item, 0).slice(0, -1);

/**
 * Whether a decision's effect is in the task state its own case left (the decision plus its effect is the outcome): a named
 * task must be that conversation's, a note must add a comment in this case, each alert decision needs its own alert, a wait
 * its obligation, and a close its conversation's task closed in this case.
 */
function effectHolds(outcome: string, d: Detail, w: Window, on: { item: string; conv: string; run: string; alertsClaimed: number }): boolean {
  const { item, conv, run, alertsClaimed } = on;
  const now = w.after[run] ?? w.end;
  const prev = w.before[run] ?? w.start;
  const mine = now.filter((t) => carries(t, conv) && (d.task === undefined || t.number === d.task));
  switch (labelOf(outcome)) {
    case "owner":
      return mine.some((t) => t.assignee === "owner");
    case "agent":
      return mine.some((t) => t.assignee !== "owner" && t.assignee !== AGENT && (!d.agent || t.assignee === d.agent));
    case "note":
      // On the task the accepted decision named, whichever conversation it holds (Intake also notes a chat's or a related task).
      return now.some((t) => (d.task === undefined ? carries(t, conv) : t.number === d.task) && t.comments > (prev.find((p) => p.number === t.number)?.comments ?? 0));
    case "alert":
      return (w.alerts[run] ?? 0) >= alertsClaimed;
    case "nothing":
      // Nothing filed for this item: no task under its own key, no obligation (another item of the conversation may file).
      return !now.some((t) => t.run === run && t.markers.some((m) => m === itemKey(item) || m.startsWith(obPrefix(item))));
    case "waiting":
      return now.some((t) => t.markers.some((m) => m.startsWith(obPrefix(item))));
    case "closed":
      return now.some((t) => carries(t, conv) && t.status === "done" && prev.find((p) => p.number === t.number)?.status !== "done");
    default:
      return false;
  }
}

/** The new outcome of each item: what the replay's Intake decided when its effect holds, else `missing` (no decision) or `unbacked`. */
export function outcomes(items: readonly ItemRef[], w: Window): Map<string, string> {
  const runs = new Map(w.runs.map((r) => [r.id, r]));
  const details = new Map<string, Map<string, Map<string, Detail>>>();
  const out = new Map<string, string>();
  for (const it of items) {
    const decided = z.record(z.string(), z.string().nullable()).catch({}).parse(w.own[it.run] ?? {});
    const got = decided[it.item];
    if (!got) {
      out.set(it.key, "missing");
      continue;
    }
    if (!details.has(it.run)) details.set(it.run, detailsOf(runs.get(it.run)));
    const d = details.get(it.run)?.get(it.item)?.get(got) ?? {};
    const alerts = Object.values(decided).filter((x) => x === "alert").length;
    out.set(it.key, effectHolds(got, d, w, { item: it.item, conv: it.conv, run: it.run, alertsClaimed: alerts }) ? got : "unbacked");
  }
  return out;
}

/** Items whose backed new outcome differs from an uncorrected reference: the blind judge rules on these. */
function toJudge(items: readonly ItemRef[], got: ReadonlyMap<string, string>): ItemRef[] {
  // A missing or unbacked decision is a miss, never a judged alternative.
  return items.filter((it) => {
    const g = got.get(it.key) ?? "missing";
    return !it.corrected && g !== it.reference && g !== "missing" && g !== "unbacked";
  });
}

type IntakeScore = {
  verdict: "pass" | "fail" | "insufficient";
  failed: string[];
  items: number;
  corrected: number;
  // Decided `waiting` or `closed` (no item reference), and left out for a cancel nobody can attribute.
  skipped: number;
  uncertain: number;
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

function scoreIntake(o: {
  items: readonly ItemRef[];
  run1: ReadonlyMap<string, string>;
  run2: ReadonlyMap<string, string>;
  // Item → whether the judge ruled the new decision as good as or better than today's.
  judged: ReadonlyMap<string, boolean>;
  state: Window;
  closed: ReadonlySet<string>;
  convs: ReadonlySet<string>;
  coverage: number;
  days: number;
  skipped?: number;
  uncertain?: number;
}): IntakeScore {
  const n = o.items.length;
  const corrected = o.items.filter((i) => i.corrected).length;
  const agree = o.items.filter((i) => o.run1.get(i.key) === i.reference).length;
  const judgedEqual = o.items.filter((i) => !i.corrected && o.run1.get(i.key) !== i.reference && o.judged.get(i.key) === true).length;
  const noise = n ? o.items.filter((i) => o.run1.get(i.key) !== o.run2.get(i.key)).length / n : 0;
  const convs = new Set(o.items.map((i) => i.conv).filter(Boolean));
  // A conversation with more than one open task at the end: a closed one and the new ask after it are not two. A waiting
  // obligation is its own filing (one item may owe several), never a duplicate triage task.
  const counted = o.state.end.filter((t) => (t.status === "open" || t.status === "waiting_owner") && !t.markers.some((m) => m.startsWith("intake:ob:")));
  const duplicates = [...convs].filter((c) => counted.filter((t) => carries(t, c)).length > 1).length;
  // An owner task Intake filed for an owner decision (under the item's own key) that is not the owner's, whether or not the
  // decision counted as backed.
  const decidedOwner = (i: ItemRef) => z.record(z.string(), z.string().nullable()).catch({}).parse(o.state.own[i.run] ?? {})[i.item] === "owner";
  const ownerKeys = new Set(o.items.filter(decidedOwner).map((i) => itemKey(i.item)));
  const ownerMisassigned = o.state.end.filter((t) => t.markers.some((m) => ownerKeys.has(m)) && t.assignee !== "owner").length;
  const closedRef = [...o.closed].filter((c) => o.convs.has(c));
  const closedNew = closedRef.filter((c) => o.state.end.some((t) => carries(t, c) && t.status === "done" && t.seeded !== "closed")).length;
  const urgent = o.items.filter((i) => i.reference === "alert");
  const recall = (pick: (i: ItemRef) => boolean) => (urgent.length ? urgent.filter(pick).length / urgent.length : 1);
  const today = n ? 1 - corrected / n : 0;
  const now = n ? (agree + judgedEqual) / n : 0;
  const s = {
    items: n,
    corrected,
    skipped: o.skipped ?? 0,
    uncertain: o.uncertain ?? 0,
    today_accuracy: today,
    new_accuracy: now,
    agree,
    judged_equal: judgedEqual,
    noise,
    duplicates,
    owner_misassigned: ownerMisassigned,
    evidence_closed: { reference: closedRef.length, new: closedNew },
    urgent_recall: { today: recall((i) => i.today === "alert"), new: recall((i) => o.run1.get(i.key) === "alert"), n: urgent.length },
  };
  const failed = [
    ...(now < today ? ["accuracy"] : []),
    ...(noise > NOISE_MAX ? ["noise"] : []),
    ...(duplicates > 0 ? ["duplicates"] : []),
    ...(ownerMisassigned > 0 ? ["owner_assignee"] : []),
    ...(closedNew < closedRef.length ? ["closed_on_evidence"] : []),
    ...(s.urgent_recall.new < s.urgent_recall.today ? ["urgent_recall"] : []),
    ...(o.coverage < COVERAGE_MIN ? ["coverage"] : []),
  ];
  const small = n < MIN_ITEMS || o.days < MIN_DAYS;
  return { ...s, verdict: failed.length ? "fail" : small ? "insufficient" : "pass", failed: small ? [...failed, "size"] : failed };
}

/** The item the judge reads: its source event as Intake held it. */
const itemText = (it: ItemRef) => `One incoming item to triage:\n${JSON.stringify(it.ev)}`;

async function score(x: Parameters<ModuleEval["score"]>[0]) {
  const [w1, w2] = x.windows;
  // A case either replay could not finish has no comparable outcome.
  const failed = new Set([...w1.runs, ...w2.runs].filter((r) => r.failed).map((r) => r.id));
  const kept = x.cases.filter((c) => !failed.has(c.id));
  const refs = intakeReferences(kept);
  const got1 = outcomes(refs.items, w1);
  const got2 = outcomes(refs.items, w2);
  const judged = new Map<string, boolean>();
  const verdicts = new Map<string, string>();
  let unscored = 0;
  const queue = toJudge(refs.items, got1);
  const it = queue.values();
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(x.concurrency, queue.length)) }, async () => {
      for (const i of it) {
        const v = await x.judge({ id: i.item, work: itemText(i), today: `Decision: ${i.reference}`, now: `Decision: ${got1.get(i.key) ?? "missing"}` });
        // A verdict the judge never gave counts as a miss, and is reported as unscored.
        if (!v) unscored++;
        else verdicts.set(i.key, v.winner);
        judged.set(i.key, v !== undefined && v.winner !== "today");
      }
    }),
  );
  // Days that contribute scored items, not days merely read.
  const days = new Set(refs.items.map((i) => i.day)).size;
  const convs = new Set(kept.flatMap((c) => (ownOf(c)?.items ?? []).map((i) => i.conv)));
  const s = scoreIntake({ items: refs.items, run1: got1, run2: got2, judged, state: w1, closed: closedOnEvidence(kept), convs, coverage: x.coverage, days, skipped: refs.skipped, uncertain: refs.uncertain });
  return { score: s, days, unscored, detail: { items: refs.items.map((i) => ({ case: i.run, item: i.item, today: i.today, reference: i.reference, corrected: i.corrected, new: got1.get(i.key) ?? "missing", second: got2.get(i.key) ?? "missing", ...(verdicts.has(i.key) ? { verdict: verdicts.get(i.key) } : {}) })) } };
}

export const intakeEval = { module: "intake", connections: ["intake"], capture, seed, idle, observe, score } satisfies ModuleEval;
