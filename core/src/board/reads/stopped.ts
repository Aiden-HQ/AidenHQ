// Parked work as Home says it: the owner's own, and the settler's settle tasks, which nobody else hears of. Work stopped for one
// cause the owner can fix is one row, as is settle work with no such cause; the rest is a row per task.
import { z } from "zod";
import { FAILED, OWNER_AUTHOR_SQL, PARKED, type UserId, type WorkspaceId } from "../../kinds/index.ts";
import { PROVIDER_IDS, PROVIDER_LABEL } from "../../models/index.ts";
import type { Tx } from "../../store/index.ts";
import { OWNER_FILED_SQL, SETTLE_NOTICE, waitingForProvider } from "../../work/index.ts";
import { StoppedWork } from "../contract.ts";
import { awake, identifier, iso, Num } from "./common.ts";
import { failureFacts, failureOf } from "./failure.ts";

// The owner's: a task they filed, or work their own words started, whoever opened its chat or task.
const THEIRS = `(${OWNER_FILED_SQL("t")} or exists (select 1 from core.work_items wi
  join core.inputs n on n.workspace_id = wi.workspace_id and n.agent_id = wi.agent_id and n.task_id = wi.task_id and n.revision > wi.from_rev and n.revision <= wi.to_rev
  where wi.workspace_id = p.workspace_id and wi.id = p.item and n.authority = 'owner' and ${OWNER_AUTHOR_SQL("n.sender")}))`;
// A range of the effects' key, so the settle filings are read once through it.
const SETTLE = `t.id::text in (select e.ref_id from core.effects e where e.workspace_id = $1 and e.effect_key >= 'settle' and e.effect_key < 'settlf'
  and e.kind = 'create_task' and ${SETTLE_NOTICE})`;

// One per task however many of its items wait for a retry. Newer input that is due runs by itself; input for later leaves it stopped until then.
const PARKED_WORK = `select distinct on (t.id) t.id, t.number, t.title, g.key as agent_key, g.name as agent_name, coalesce(f.at, t.updated_at) as since, f.why, f.fact, s.provider, ${SETTLE} as settle
  from core.pending p join core.tasks t on t.workspace_id = p.workspace_id and t.id = p.task_id join core.agents g on g.workspace_id = p.workspace_id and g.id = p.agent_id
    left join lateral (select a.id, coalesce(a.ended_at, a.started_at) as at, a.why, ${failureFacts("a")} as fact from core.attempts a
      where a.workspace_id = p.workspace_id and a.task_id = p.task_id and a.work_item = p.item and a.state in ('failed', 'refused') order by a.started_at desc limit 1) f on true
    left join lateral (select x.provider from core.sandboxes x where x.workspace_id = p.workspace_id and x.launched_by = f.id order by x.created_at desc limit 1) s on true
  where p.workspace_id = $1 and (${PARKED("p")} or (${FAILED("p")} and p.due_at > $3)) and t.status = 'open' and t.merged_into is null and ${awake("'task:' || t.id")}
    and ($4::text is null or g.key = $4) and (${THEIRS} or ${SETTLE})
  order by t.id, since desc`;

const Parked = z.object({ id: z.string(), number: Num, title: z.string(), agent_key: z.string(), agent_name: z.string(), since: z.date(), why: z.string().nullable(), fact: z.unknown(), provider: z.enum(PROVIDER_IDS).nullable(), settle: z.boolean() });

type Group = z.infer<typeof StoppedWork>;

/** A settle task on Home: its own title is the settler's cue, in words only its handbook knows. */
const SETTLE_SHOWN = "Check on work that stopped";

type Row = { kind: "failed" | "stopped"; id: string; since: string; task_id: string | null; number: number | null; title: string; agent_key: string | null; agent_name: string | null; extra: string | null; fact: unknown };

const waiting = (tasks: Group["tasks"]): string => `${tasks.length === 1 ? "1 task is" : `${tasks.length} tasks are`} waiting.`;
// A spend limit's work resumes when there is room (work/capped.ts). A provider's resumes after a run on it that worked
// (work/retries.ts), so one Try again starts the rest (`follow`). Any other is tried again one by one.
const resumesSay = (n: number, fix: Group["fix"], follow: boolean): string =>
  fix === "limit" ? `${n === 1 ? "It continues by itself" : "They continue by themselves"} once fixed.`
  : n === 1 ? "Try it again once fixed."
  : follow ? "Once fixed, try one again and the rest follow."
  : "Try each again once fixed.";

/** The rows of parked work, for Home's one list. `agentKey`: only that agent's, grouped among themselves. */
export async function stopped(tx: Tx, ws: WorkspaceId, user: UserId, now: Date, agentKey: string | null): Promise<Row[]> {
  const found = (await tx.query(PARKED_WORK, [ws, user, now, agentKey])).rows.map((r) => Parked.parse(r)).sort((a, b) => b.since.getTime() - a.since.getTime());
  if (!found.length) return [];
  const provider = await waitingForProvider(tx, ws);
  const single: Row[] = [];
  const groups = new Map<string, { title: string; since: Date } & Group>();
  for (const p of found) {
    const failed = failureOf(p.fact);
    const fix = failed?.fix ?? "retry";
    if (fix === "retry" && !p.settle) {
      single.push({ kind: "failed", id: p.id, since: iso(p.since), task_id: p.id, number: p.number, title: p.title, agent_key: p.agent_key, agent_name: p.agent_name, extra: p.why, fact: p.fact });
      continue;
    }
    const account = fix === "signin" || fix === "credit" ? p.provider : null;
    const key = `${fix}:${failed?.connection ?? account ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      const said = failed?.says ?? "";
      const title =
        fix === "retry" ? "Some work stopped and needs another try."
        : account && fix === "credit" ? `Your ${PROVIDER_LABEL[account]} account is out of credit`
        : account ? `${PROVIDER_LABEL[account]} refused your sign-in or key`
        : said.replace(/^./, (c) => c.toUpperCase());
      groups.set(key, (group = { title, since: p.since, fix, connection: failed?.connection ?? null, tasks: [] }));
    }
    group.tasks.push({ id: p.id, identifier: identifier(p.number), title: p.settle ? SETTLE_SHOWN : p.title, agent: p.agent_key, retry: fix !== "limit" });
  }
  const grouped = [...groups].map(([id, { title, since, ...fact }]): Row => ({
    kind: "stopped", id, since: iso(since), task_id: null, number: null, title, agent_key: agentKey, agent_name: null,
    extra: fact.fix === "retry" ? waiting(fact.tasks) : `${waiting(fact.tasks)} ${resumesSay(fact.tasks.length, fact.fix, fact.tasks.every((t) => provider.has(t.id)))}`,
    fact,
  }));
  return [...single, ...grouped];
}
