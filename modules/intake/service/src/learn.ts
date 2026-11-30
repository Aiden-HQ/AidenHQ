// Learned rules and owner corrections (spec §3 "Rules").
// - Learned: when the agent's last LEARN_RUN decisions on one narrow key (a sender, or a channel, with its connection) within
//   LEARN_WINDOW_MS are identical and no owner rule covers the key, Intake files an `intake.rule` write. The AI reviewer checks
//   it with the items it would have matched; the executor activates it only on a finished approval (never a fail-open one),
//   and rechecks for a conflicting owner rule. A refused or unreviewed proposal is dropped and proposed again only after the
//   next LEARN_RUN decisions.
// - Owner corrections come from task facts, and only the owner's own (actor `account:…`): a cancel within 48 h of filing is a
//   drop on the item's sender, a reassign to an agent a route to it. The page's "Never show me this" is an owner drop. Each
//   is keyed by its source (idempotent), can be undone on the page, and removes any learned rule on the same key.
import { fence } from "@aidenhq/sdk/fence";
import type { Executor, ExecuteRequest, PlanRequest, PlanResult } from "@aidenhq/sdk/executor";
import type { Kernel } from "./effects.ts";
import { keysOf } from "./rules.ts";
import type { Match, Store } from "./store.ts";

export const LEARN_RUN = 20, LEARN_WINDOW_MS = 14 * 864e5, CANCEL_WINDOW_MS = 48 * 3600_000;
type Log = (msg: string, f?: Record<string, unknown>) => void;

/** A narrow key (`<connection>|author|<x>` or `<connection>|resource|<x>`) as a rule's match. */
export function matchOf(key: string): Match {
  const [connection, field, ...rest] = key.split("|");
  const v = rest.join("|");
  return field === "author" ? { connection: connection!, author: [v] } : { connection: connection!, resource: [v] };
}
/** The rule action an outcome becomes; an alert or a note is never learned. */
const STALE_PROPOSAL_MS = 24 * 3600_000;
const actionOf = (outcome: string) => (outcome === "nothing" ? "drop" : outcome === "owner" ? "route:owner" : outcome.startsWith("agent:") ? `route:${outcome.slice(6)}` : undefined);

export type RuleArgs = { key: string; name?: string; match: Match; action: string; evidence: { at: string; kind: string; from: string; text: string }[] };

/** The keys due a proposal now: LEARN_RUN identical decisions in a row, after the last dropped proposal, no owner rule, no open one. */
export function dueProposals(store: Store, now: number): RuleArgs[] {
  const q = (sql: string) => store.db.prepare(sql);
  const keys = q("SELECT DISTINCT key FROM decisions WHERE at >= ?").all(now - LEARN_WINDOW_MS) as { key: string }[];
  const out: RuleArgs[] = [];
  for (const { key } of keys) {
    const p = q("SELECT state, after, at FROM proposals WHERE key = ?").get(key) as { state: string; after: number; at: number } | undefined;
    // A proposal still filed after a day was refused or never ran (the kernel calls the executor only on an approval): it counts
    // as dropped, and only decisions after it count toward the next one.
    if (p && p.state !== "dropped" && !(p.state === "filed" && now - p.at > STALE_PROPOSAL_MS)) continue;
    if (q("SELECT 1 FROM rules WHERE key = ? AND origin IN ('owner', 'learned')").get(key)) continue;
    const last = q("SELECT outcome, item FROM decisions WHERE key = ? AND at >= ? AND at > ? ORDER BY at DESC, rowid DESC LIMIT ?").all(key, now - LEARN_WINDOW_MS, p ? (p.state === "filed" ? p.at : p.after) : 0, LEARN_RUN) as { outcome: string; item: string }[];
    if (last.length < LEARN_RUN || new Set(last.map((d) => d.outcome)).size !== 1) continue;
    const action = actionOf(last[0]!.outcome);
    if (!action) continue;
    const evidence = last.slice(0, 10).flatMap((d) => {
      const row = q("SELECT refs FROM pending WHERE id = ?").get(d.item) as { refs: string } | undefined;
      if (!row) return [];
      const e = JSON.parse(row.refs);
      return [{ at: String(e.at ?? ""), kind: String(e.kind), from: String(e.author_name ?? e.author ?? ""), text: String(e.text ?? "").slice(0, 200) }];
    });
    // The name a person reads for the key (the sender's or the channel's), from the items it learned from.
    const name = last.map((d) => q("SELECT refs FROM pending WHERE id = ?").get(d.item) as { refs: string } | undefined).flatMap((r) => (r ? keysOf(JSON.parse(r.refs)) : [])).find((k) => k.key === key)?.name;
    out.push({ key, ...(name ? { name } : {}), match: matchOf(key), action, evidence });
  }
  return out;
}

/** Files each due proposal as an `intake.rule` write on Intake's quiet holder task (a reviewed write needs a task). */
export async function proposeLearned(kernel: Kernel, store: Store, now: number, holder: () => Promise<string>, log: Log): Promise<number> {
  let n = 0;
  for (const args of dueProposals(store, now)) {
    try {
      const r = await kernel.call("POST", "/v1/writes", { kind: "intake.rule", args, task: await holder() });
      store.db.prepare("INSERT INTO proposals (key, state, record, after, at) VALUES (?, 'filed', ?, 0, ?) ON CONFLICT (key) DO UPDATE SET state = 'filed', record = excluded.record, at = excluded.at").run(args.key, String(r.id ?? ""), now);
      n++;
    } catch (e) { log("learned rule not proposed yet", { key: args.key, err: String((e as Error).message).slice(0, 200) }); }
  }
  return n;
}

/**
 * Adds an owner rule (a correction or the page's "Never show me this"). The latest word on a key wins: any learned rule and any
 * earlier owner rule on the same key go.
 */
export function ownerRule(store: Store, r: { key: string; action: string; source: string; name?: string | null }, now: number): number {
  return store.tx(() => {
    for (const x of store.db.prepare("SELECT id FROM rules WHERE origin IN ('learned', 'owner') AND key = ? AND source != ?").all(r.key, r.source) as { id: number }[]) store.dropRule(x.id);
    return store.putRule({ origin: "owner", match: matchOf(r.key), action: r.action, key: r.key, name: r.name ?? null, source: r.source }, now);
  });
}

const ACTION = /^(drop|note|leave|route:owner|route:[a-z0-9][a-z0-9-]{0,40})$/;

/** The `intake.rule` executor (executor@1): plan checks and describes the rule; execute activates it on a finished approval. */
export function ruleExecutor(store: Store, now: () => number): Executor {
  const check = (a: RuleArgs) => {
    if (!a || typeof a.key !== "string" || !/^[\w.-]+\|(author|resource)\|.{1,200}$/.test(a.key) || !ACTION.test(String(a.action))) throw Object.assign(new Error("a rule is { key: <connection>|author|resource|<value>, action, evidence }"), { code: "bad_rule" });
    return { ...a, match: matchOf(a.key) };
  };
  return {
    async plan(req: PlanRequest): Promise<PlanResult> {
      const a = check(req.args);
      const [connection, field, ...v] = a.key.split("|");
      const who = `${field === "author" ? "from" : "in"} ${v.join("|")} (${connection})`;
      const verb = a.action === "drop" ? "set aside without a task" : a.action === "route:owner" ? "made a task for the owner" : a.action.startsWith("route:") ? `handed to ${a.action.slice(6)}` : a.action;
      return {
        args: a,
        card: {
          target: who,
          sentence: `Intake learned a rule: items ${who} are ${verb}, as its last ${LEARN_RUN} decisions on them were.`,
          changes: `New learned rule: ${a.action} for items ${who}. The owner can undo it on Intake's page.`,
          reads: "The recent items it would have matched are below, as data.",
          details: fence(a.evidence.map((e) => `- ${e.at} ${e.kind} from ${e.from}: ${e.text}`).join("\n").slice(0, 6000), "intake.rule evidence"),
        },
      };
    },
    async execute(rec: ExecuteRequest): Promise<{ ok: boolean; text: string }> {
      const a = check(rec.args);
      const t = now();
      // A finished AI approval, or the owner's own approval (a card at autonomy below full): never a fail-open one.
      const review = (rec as ExecuteRequest & { review?: { decision: string; code: string | null } }).review;
      if (!((review?.decision === "approve" && review.code !== "fail_open") || review?.decision === "owner")) {
        store.db.prepare("UPDATE proposals SET state = 'dropped', after = ? WHERE key = ?").run(t, a.key);
        return { ok: false, text: "No finished review: the rule is not activated, and is proposed again after the next decisions." };
      }
      return store.tx(() => {
        if (store.db.prepare("SELECT 1 FROM rules WHERE origin = 'owner' AND key = ?").get(a.key)) {
          store.db.prepare("UPDATE proposals SET state = 'dropped', after = ? WHERE key = ?").run(t, a.key);
          return { ok: false, text: "The owner has a rule for these items already; the learned rule is not activated." };
        }
        store.putRule({ origin: "learned", match: a.match, action: a.action, key: a.key, name: a.name ?? null, source: `learned:${a.key}` }, t);
        store.db.prepare("INSERT INTO proposals (key, state, record, after, at) VALUES (?, 'active', ?, 0, ?) ON CONFLICT (key) DO UPDATE SET state = 'active', at = excluded.at").run(a.key, rec.id, t);
        return { ok: true, text: `Learned rule active: ${a.action} for ${a.key}.` };
      });
    },
  };
}

type Fact = { seq: number; type: string; task: string | null; actor?: string; at?: string; data?: Record<string, unknown> };

/**
 * Reads the fact log after Intake's cursor (GET /v1/facts: seq, type, task) and, for a status or assignee change on a task one
 * of Intake's conversations points at, its full fact (GET /v1/flow?task=: actor and data). A close marks the task closed; the
 * owner's cancel soon after filing and the owner's reassign to an agent become owner rules on the item's sender.
 */
export async function corrections(kernel: Kernel, store: Store, now: number, log: Log): Promise<number> {
  const since = store.get("facts");
  if (since === undefined) { store.set("facts", String((await kernel.call("GET", "/v1/facts")).tail)); return 0; }
  const page = (await kernel.call("GET", `/v1/facts?since=${since}&limit=1000`)) as { facts: Fact[]; tail: number };
  let n = 0;
  for (const f of page.facts) {
    if (!f.task || !["task.status_changed", "task.assignee_changed"].includes(f.type)) continue;
    const marks = store.markersOf(f.task);
    if (!marks.length) continue;
    const full = ((await kernel.call("GET", `/v1/flow?task=${encodeURIComponent(f.task)}`)) as { facts?: Fact[] }).facts?.find((x) => x.seq === f.seq);
    if (!full) continue;
    const to = String(full.data?.to ?? "");
    if (f.type === "task.status_changed" && (to === "done" || to === "cancelled")) {
      // A Gmail thread whose task closes loses `Aiden` (once per task: a stable effect key), unless Intake closed it because the
      // label was already removed (its marker is closed by then).
      for (const g of marks.filter((x) => x.open && x.conv.startsWith("gmail:") && !x.conv.startsWith("gmail:label:"))) store.enqueue("unlabel", `unlabel:${f.task}:${g.conv}`, { thread: g.conv.slice("gmail:".length), account: g.account ?? null }, now);
      store.closeTask(f.task);
    }
    if (!String(full.actor ?? "").startsWith("account:")) continue;
    const m = marks.find((x) => x.key) ?? marks[0]!;
    if (!m.key) continue;
    const filed = Math.min(...marks.map((x) => x.at));
    if (f.type === "task.status_changed" && to === "cancelled" && Date.parse(String(full.at ?? "")) - filed <= CANCEL_WINDOW_MS) { ownerRule(store, { key: m.key, action: "drop", source: `fact:${f.seq}`, name: m.name ?? null }, now); n++; }
    if (f.type === "task.assignee_changed" && to && to !== "owner") { ownerRule(store, { key: m.key, action: `route:${to}`, source: `fact:${f.seq}`, name: m.name ?? null }, now); n++; }
  }
  store.set("facts", String(page.tail));
  if (n) log("owner corrections became rules", { n });
  return n;
}
