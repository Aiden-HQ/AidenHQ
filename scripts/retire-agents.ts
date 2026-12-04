import type { Api } from "./record-agent.ts";

interface Cfg { agents?: Record<string, { roles?: string[]; member_of?: string }>; routines?: Record<string, { title?: string }> }
type Step = (msg: string) => void;
type Row = Record<string, any>;

/** Setup-owned agents (setupKey aidenhq:<key>) no longer configured are terminated; ensureAgents ignores terminated agents and creates a fresh one if the key returns. Then every open task a terminated agent holds is re-homed (rehomeStranded). */
export async function retireUnconfigured({ api, companyId, cfg, grants, step }: { api: Api; companyId: string; cfg: Cfg; grants?: LogGrant; step: Step }) {
  const keys = new Set(Object.keys(cfg.agents ?? {}).map((k) => `aidenhq:${k}`));
  const { json: all } = await api("GET", `/api/companies/${companyId}/agents`);
  const owned = all.filter((x: Row) => String(x.metadata?.setupKey ?? "").startsWith("aidenhq:") && x.status !== "terminated");
  for (const x of owned.filter((x: Row) => !keys.has(x.metadata.setupKey))) {
    await api("POST", `/api/agents/${x.id}/terminate`, {});
    step(`Terminated ${x.name} (no longer configured)`);
  }
  await rehomeStranded({ api, companyId, cfg, grants, step });
}

const OPEN = "backlog,todo,in_progress,in_review,blocked";

/** Team members (metadata.memberOf) no longer configured that still hold open tasks: setup refuses to go on while any is listed (no single successor). */
export async function busyRemovedMembers({ api, companyId, cfg }: { api: Api; companyId: string; cfg: Cfg }) {
  const { json: all } = await api("GET", `/api/companies/${companyId}/agents`);
  const gone = all.filter((x: Row) => x.metadata?.memberOf && x.status !== "terminated" && !Object.hasOwn(cfg.agents ?? {}, String(x.metadata.setupKey ?? "").replace(/^aidenhq:/, "")));
  const out: { name: string; tasks: string[] }[] = [];
  for (const x of gone) {
    const open = await openIssues(api, companyId, x.id);
    if (open.length) out.push({ name: x.name, tasks: open.map((i: Row) => i.identifier ?? i.id) });
  }
  return out;
}

/** The grants table's log tasks (Fleet issues, each agent's review log and chat task, each app's task): only setup changes them (cp.ts), so the sweep neither re-homes nor triages them. */
interface RetiredLogs { chat_task?: string[]; review_log?: string[] }
interface LogGrant { agents?: Record<string, { review_log?: string; chat_task?: string } | undefined>; fleet_issues?: string; retired_logs?: RetiredLogs; apps?: Record<string, { task?: string } | undefined> }

/** Log task ids and identifiers, split into chat tasks (a retired agent's own may be cancelled) and shared review/Fleet logs. */
export function logTaskIds(grants: LogGrant) {
  const agents = Object.values(grants.agents ?? {}).filter((a): a is { review_log?: string; chat_task?: string } => Boolean(a));
  const str = (x?: string): x is string => typeof x === "string" && x !== "";
  const retired = grants.retired_logs ?? {};
  return {
    chat: new Set([
      ...agents.flatMap((a) => (str(a.chat_task) ? [a.chat_task] : [])),
      ...(retired.chat_task ?? []).filter(str),
    ]),
    shared: new Set([
      ...agents.flatMap((a) => (str(a.review_log) ? [a.review_log] : [])),
      ...(retired.review_log ?? []).filter(str),
      ...(str(grants.fleet_issues) ? [grants.fleet_issues] : []),
      ...Object.values(grants.apps ?? {}).flatMap((a) => (str(a?.task) ? [a.task] : [])),
    ]),
  };
}

/** Log tasks of agents the table no longer lists, carried in `retired_logs` so later setups still skip them and retry a chat cancellation. */
export function carryRetiredLogs(prev: LogGrant, configuredIds: Set<string>): RetiredLogs {
  const chat = [...(prev.retired_logs?.chat_task ?? [])];
  const review = [...(prev.retired_logs?.review_log ?? [])];
  for (const [id, g] of Object.entries(prev.agents ?? {})) {
    if (!g || configuredIds.has(id)) continue;
    if (g.chat_task) chat.push(g.chat_task);
    if (g.review_log) review.push(g.review_log);
  }
  const unique = (xs: string[]) => [...new Set(xs.filter((x) => typeof x === "string" && x !== ""))];
  return { chat_task: unique(chat), review_log: unique(review) };
}

/** Every open task held by a gone agent moves to backlog, held by its successor: the live agent with its key, else the configured agent holding one of its roles, else the chief of staff (kernel.fleet-admin). Backlog wakes nobody: each successor gets ONE todo task listing what it holds. Idempotent; a failed move is named and retried next run. Log tasks are exempt (the kernel refuses writes on them): a retired agent's chat task is cancelled as the owner, shared logs stay put. */
async function rehomeStranded({ api, companyId, cfg, grants = {}, step }: { api: Api; companyId: string; cfg: Cfg; grants?: LogGrant; step: Step }) {
  const live = (await api("GET", `/api/companies/${companyId}/agents`)).json.filter((x: Row) => x.status !== "terminated");
  const liveIds = new Set(live.map((x: Row) => x.id));
  const logs = logTaskIds(grants);
  const holders = new Map<string, Row | null>();
  const holder = async (id: string) => {
    if (!holders.has(id)) holders.set(id, await api("GET", `/api/agents/${id}`).then((r) => r.json ?? null, (e: Error) => (/\b404\b/.test(e.message) ? null : Promise.reject(e))));
    return holders.get(id)!;
  };
  const stranded = (await openIssues(api, companyId)).filter((i) => i.assigneeAgentId && !liveIds.has(i.assigneeAgentId));
  if (!stranded.length) return;
  const byKey = (key: string) => live.find((x: Row) => x.metadata?.setupKey === `aidenhq:${key}`);
  const leads = Object.entries(cfg.agents ?? {}).filter(([, a]) => !a.member_of);
  const chief = leads.find(([, a]) => a.roles?.includes("kernel.fleet-admin"));
  const successors = new Map<string, Row | undefined>();
  const successor = async (id: string) => {
    if (successors.has(id)) return successors.get(id);
    const gone = await holder(id);
    if (gone && gone.status !== "terminated") { successors.set(id, undefined); return undefined; }
    const key = String(gone?.metadata?.setupKey ?? "").replace(/^aidenhq:/, "");
    const roles: string[] = Array.isArray(gone?.metadata?.roles) ? gone!.metadata.roles : [];
    const heir = leads.find(([k, a]) => a.roles?.some((r) => roles.includes(r)) && byKey(k));
    const to = (key && byKey(key)) || (heir && byKey(heir[0])) || (chief && byKey(chief[0]));
    if (!to) console.warn(`! the open tasks of ${gone?.name ?? id} stay on it: no live successor and no chief of staff`);
    successors.set(id, to ? { ...to, from: gone?.name ?? id } : undefined);
    return successors.get(id);
  };
  const plan = new Map<string, { to: Row; tasks: Row[] }>();
  for (const i of stranded) {
    const gone = await holder(i.assigneeAgentId);
    if (gone && gone.status !== "terminated") continue; // not gone: the board's list was stale
    // Cancel a retired agent's chat task as the owner: the kernel refuses the agent's own write (cp.ts), and a returning key gets a fresh one.
    if (logs.chat.has(i.id) || logs.chat.has(i.identifier)) {
      try {
        await api("PATCH", `/api/issues/${i.id}`, { status: "cancelled" }, { allow: [404, 409] });
        step(`Cancelled ${i.identifier ?? i.id} (the chat task of retired ${gone?.name ?? i.assigneeAgentId})`);
      } catch (e) {
        console.warn(`! couldn't cancel the chat task ${i.identifier ?? i.id} of retired ${gone?.name ?? i.assigneeAgentId} (the next setup tries again): ${(e as Error).message}`);
      }
      continue;
    }
    // The shared review and Fleet issues logs: not one agent's to cancel, and never re-homed either.
    if (logs.shared.has(i.id) || logs.shared.has(i.identifier)) continue;
    const to = await successor(i.assigneeAgentId);
    if (to) (plan.get(to.id) ?? plan.set(to.id, { to, tasks: [] }).get(to.id)!).tasks.push({ ...i, from: to.from });
  }
  // The triage task first: a move that fails later is listed once more by the next run's, never lost from both.
  for (const { to, tasks } of plan.values()) {
    const lines = tasks.map((i) => `- ${i.identifier ?? i.id}: ${i.title ?? ""} (was ${i.from}'s, ${i.status})`);
    const description = `These open tasks were held by agents that are no longer configured, so nothing would ever run them. Setup moved each to your backlog. For each one: close it if it is done or no longer wanted, or delegate it to the agent that does that work now.\n\n${lines.join("\n")}`;
    await api("POST", `/api/companies/${companyId}/issues`, { title: `Triage ${tasks.length} task${tasks.length === 1 ? "" : "s"} from retired agents`, description, status: "todo", assigneeAgentId: to.id });
    let n = 0;
    for (const i of tasks) {
      try {
        await api("PATCH", `/api/issues/${i.id}`, { status: "backlog", assigneeAgentId: to.id, assigneeUserId: null });
        n++;
      } catch (e) {
        console.warn(`! couldn't move ${i.identifier ?? i.id} off its retired holder (the next setup tries again): ${(e as Error).message}`);
      }
    }
    step(`Moved ${n} of ${tasks.length} open task${tasks.length === 1 ? "" : "s"} of retired agents to ${to.name}'s backlog, with one task to triage them`);
  }
}

async function openIssues(api: Api, companyId: string, assigneeAgentId?: string) {
  const all: Row[] = [];
  for (let offset = 0; ; offset += 500) {
    const q = new URLSearchParams({ status: OPEN, ...(assigneeAgentId ? { assigneeAgentId } : {}), limit: "500", offset: String(offset) });
    const page = (await api("GET", `/api/companies/${companyId}/issues?${q}`)).json;
    all.push(...page);
    if (page.length < 500) return all;
  }
}
