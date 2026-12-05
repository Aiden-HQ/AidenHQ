// No dead ends: what an agent's task needs reaches whoever can decide it. The kernel's settler routing (kernel POST /v1/escalate,
// escalate.ts route()) decides: an open parent that can take wakes hears it as a wake notice, which wakes its agent; with no such
// parent, the Fleet Steward gets it (the chief of staff for the Steward's own task) as one task per blocked episode, stop or missing
// request, keyed so a retry files nothing twice. When no agent holds the settler's role, the kernel answers "unavailable" and
// dispatch leaves one note on the task. Dispatch files no card of its own and tells the owner nothing itself: it only remembers
// which route the kernel took. A closed parent, or one whose agent takes no wakes, hears nothing and falls through to the settler.
import { type Kernel } from "./kernel.ts";
import { agentMade, type Directory, type Issue } from "./thread.ts";
import { requestedParentOf, requesterOfListed } from "@aidenhq/sdk/requested-parent";

const CLOSED = new Set(["done", "cancelled"]);

/**
 * Who heard it: the open (and reachable) parent; with no open parent the kernel's settler route, "steward" or "chief_of_staff"
 * (its task is kernel-filed, so dispatch only remembers the route), or "unavailable" (no agent holds the settler's role: dispatch
 * leaves one note on the task); or "gone" (the task is closed); or nobody (an owner's task, or no request: its note stays on it).
 */
export type Told = { heard: "parent"; } | { heard: "steward" | "chief_of_staff" } | { heard: "unavailable" | "gone" } | { heard: false };

export function createAsker(kernel: Kernel) {
  /**
   * `needs`: what the task needs ("was stopped"). The needs cases always go to the kernel's settler routing, which wakes the open
   * parent when it can receive, else files the settler's task (the Fleet Steward, or the chief of staff for the Steward's own) once
   * per `key` (the blocked episode, the run) and reports which route it took. Without a need (a batch summary) only an open parent
   * hears it, as a wake notice.
   */
  async function tell(task: Issue, text: string, needs?: string, key = text, id?: string): Promise<Told> {
    // The task that asked for this one, not the task the control plane placed it under: a grandchild request becomes a
    // sibling of its requester, and its requester still hears it (requested-parent.ts).
    const asked = requestedParentOf(task);
    // The needs cases always go to the kernel's settler routing: it alone knows whether the parent can receive (open, with an
    // agent whose wakes are taken), so a parent closed since dispatch's read, or one with no agent, falls through to the settler
    // rather than being reported heard. Without a need (a batch summary) only an open parent hears it, as before.
    if (!needs) {
      // ignore: a failed read reads as none
      const parent = asked ? await kernel.task(asked).catch(() => undefined) : undefined;
      if (!parent || CLOSED.has(String(parent.status))) return { heard: false };
      await kernel.wake(parent.id, text, id);
      return { heard: "parent" };
    }
    if (!agentMade(task)) return { heard: false };
    const told = await kernel.settleRoute({ task: task.id, key: `tell:${task.id}:${key}`, body: text });
    if (told.to === "parent") return { heard: "parent" };
    if (told.to === "steward" || told.to === "chief_of_staff") return { heard: told.to };
    return { heard: told.to };
  }

  /**
   * When the last of a parent's agent-made sub-tasks ends a run, one summary for whoever asked (the parent's agent), so the
   * parent isn't silent while the results sit on N tasks. `ended`: each sub-task's last run (state), from the kernel's jobs;
   * `live`: sub-tasks with a run going. Skipped when every sub-task was cancelled. Each row is labelled from the child's live
   * state as the text is built (`working`, `waiting`, `cancelled`, `last run <state>`, else its status), never a resting status
   * while a run or a held wake is in flight, and the notice carries the batch as its producer id so it posts once.
   * Returns the key of the batch it reported (the newest job), or undefined while a sibling is still busy.
   */
  async function summarize(task: Issue, { ended, live, dir, except }: { ended: (task: string) => Promise<{ seq: number; state: string } | undefined>; live: (task: string) => Promise<boolean>; dir: Directory; except?: string }) {
    // The requester's batch: the tasks filed under it, the ones a delegation asked it for but the control plane placed beside
    // it included (requested-parent.ts), and not a task that asked for one of those.
    const asked = requestedParentOf(task);
    if (!asked) return undefined;
    // The requester's tasks wherever the control plane placed them: beside it under its parent, or at the top level when the
    // create didn't authorize the placement (kernel.children reads both). A list cuts a long description to 1200 chars, so a
    // row that may hide the requester is read whole (requested-parent.ts). The task itself is one of the batch.
    const listed = new Map<string, Issue>();
    for (const place of [asked, task.parentId].filter(Boolean) as string[]) for (const c of await kernel.children(place, task.companyId!)) listed.set(c.id, c);
    listed.set(task.id, task);
    const found = await Promise.all([...listed.values()].map(async (c) => ({
      ...c, asked: await requesterOfListed(c, (id) => kernel.task(id)),
    })));
    const siblings = found.filter((c) => c.asked === asked).filter((c) => agentMade(c) && c.assigneeAgentId && dir[c.assigneeAgentId]);
    const runs = await Promise.all(siblings.map(async (c) => ({ c, run: await ended(c.id), live: await live(c.id) })));
    if (!siblings.length || runs.some((r) => r.live || (!r.run && ["todo", "in_progress"].includes(String(r.c.status))))) return undefined;
    const rows = runs.sort((a, b) => String(a.c.identifier).localeCompare(String(b.c.identifier), undefined, { numeric: true }));
    // Read live again as the text is built: a child whose next run started (or whose wait was armed) after the batch check is
    // working or waiting now, and must not be reported by the control plane's resting status (backlog between runs).
    // `except` is the wake this call is dropping (loop.ts batch): it no longer holds the batch, so it must not label its child waiting.
    const now = await Promise.all(rows.map(async (r) => ({ working: await live(r.c.id), waiting: await kernel.wakePending(r.c.id, except ? { except } : undefined) })));
    const batch = Math.max(...rows.map((r) => r.run?.seq ?? 0));
    const failed = rows.filter((r) => r.c.status !== "cancelled" && r.run && r.run.state !== "done");
    if (!failed.length && rows.every((r) => r.c.status === "cancelled")) return batch;
    // A held wake first: an armed retry reads `live` too, and that child is waiting, not working. A task left blocked after its
    // run keeps that word beside the run's state: `last run done` alone would read as finished work.
    const label = (r: (typeof rows)[number], n: { working: boolean; waiting: boolean }) =>
      n.waiting ? "waiting" : n.working ? "working" : r.c.status === "cancelled" ? "cancelled" : r.run ? `${r.c.status === "blocked" ? "blocked, " : ""}last run ${r.run.state}` : String(r.c.status);
    const text = `**The ${rows.length} task${rows.length === 1 ? "" : "s"} for this ${rows.length === 1 ? "has" : "have"} finished a run:**\n\n${rows.map((r, i) => `- ${r.c.identifier}: ${label(r, now[i])}`).join("\n")}\n\nTheir replies are on each task.`;
    // To the task that asked for it, as a wake notice. With no open parent to hear it, and a run that stopped, the task still open
    // carries the escalation: one that ended its run and closed would route nowhere, while an open failed sibling is what the settler
    // must see. A batch with nothing failed has no ask (a stop notice for work that ended cleanly), as before.
    const open = failed.length ? rows.find((r) => r.c.status !== "cancelled" && r.c.status !== "done")?.c ?? task : task;
    await tell(open, text, failed.length ? `has ${failed.length === 1 ? "a run" : "runs"} that stopped` : undefined, text, `batch-${asked}-${batch}`);
    return batch;
  }
  return { tell, summarize };
}
