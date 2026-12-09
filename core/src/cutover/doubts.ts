import { z } from "zod";
import { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { close, type WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";

// A write that may have been sent before the cutover is imported `unknown` and held by a self-task that waits on the owner. The
// owner cannot know either, so each is settled here from the system of record, keyed by the legacy kind the import kept in the
// write's origin: a pull request that exists, a merge that happened, a task that is closed. Only a doubt no proof settles stays
// the owner's. The pass reads every imported unknown write, so it settles a cutover's doubts however long ago they were imported.

export type PullState = "open" | "merged" | "closed" | "none";
/** A pull request as GitHub shows it now: its state and the head commit it has (absent for `none`). */
export type PullFact = { state: PullState; head?: string };
export type DoubtFacts = {
  /** The pull request `repo#number`, or the newest one whose head is `branch` (`none`: no pull request at all). */
  pull?(repo: string, q: { number: number } | { branch: string }): Promise<PullFact>;
};

const Row = z.object({ id: z.string(), kind: z.string(), args: z.unknown(), status: z.string().nullable(), target: z.string().nullable() });
const SetStatus = z.object({ status: z.enum(["done", "cancelled"]) });
const Finish = z.object({ issue: z.string().optional() });
const Pushes = z.object({ only: z.array(z.object({ repo: z.string(), branch: z.string() })).min(1) });
const Merges = z.object({ prs: z.array(z.object({ repo: z.string(), number: z.number().int(), head: z.string().optional() })).min(1) });

type Verdict = { outcome: "delivered" | "failed"; proof: string } | undefined;

/** `delivered` when every state is `yes`, `failed` when none is, else undecided: a partly applied write is the owner's to look at. */
function all<T>(states: T[], yes: (s: T) => boolean, said: { yes: string; no: string }): Verdict {
  if (states.every(yes)) return { outcome: "delivered", proof: said.yes };
  if (!states.some(yes)) return { outcome: "failed", proof: said.no };
  return undefined;
}

async function judge(r: z.infer<typeof Row>, facts: DoubtFacts): Promise<Verdict> {
  switch (r.kind) {
    case "github.pr": {
      const a = Pushes.safeParse(r.args);
      if (!a.success || !facts.pull) return undefined;
      // A pull request on the branch at any head: the agent may have pushed fixes to it since it was opened.
      const states = await Promise.all(a.data.only.map(async (p) => (await facts.pull?.(p.repo, { branch: p.branch }))?.state ?? "none"));
      return all(states, (s) => s !== "none", { yes: "a pull request exists for each branch", no: "no pull request exists for any of its branches" });
    }
    case "github.merge": {
      const a = Merges.safeParse(r.args);
      if (!a.success || !facts.pull) return undefined;
      // A merge is bound to the head it was approved at: a pull request merged at another head is not this write's effect.
      const got = await Promise.all(a.data.prs.map(async (p) => ({ p, f: (await facts.pull?.(p.repo, { number: p.number })) ?? { state: "none" as const } })));
      if (got.some(({ p, f }) => f.state === "merged" && p.head && f.head && p.head !== f.head)) return undefined;
      return all(got.map(({ f }) => f.state), (s) => s === "merged", { yes: "each pull request is merged", no: "none of its pull requests is merged" });
    }
    // A finish closes the task it names, else the write's own: done now means it took effect (anything else proves nothing either way).
    case "paperclip_tasks.task_finish": {
      const a = Finish.safeParse(r.args);
      const status = a.success && a.data.issue ? r.target : r.status;
      return status === "done" ? { outcome: "delivered", proof: "the task is done" } : undefined;
    }
    // Closing another task: it is as the write said now (the target is the task the issue names, kept under its legacy number).
    case "paperclip_tasks.task_set_status": {
      const a = SetStatus.safeParse(r.args);
      return a.success && r.target === a.data.status ? { outcome: "delivered", proof: `the task is ${a.data.status}` } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Settles each imported write whose delivery is unknown that the system of record proves, and closes the self-task that held it.
 * One that cannot be read (a vendor down, no code host) stays unknown and is tried again by the next pass.
 */
export async function settleDoubts(d: { store: Store; writes: Writes; work: WorkDeps; facts: DoubtFacts }): Promise<{ settled: number; kept: number }> {
  const { rows } = await d.store.pool.query(
    `select w.workspace_id, w.id, w.args, w.origin->'request'->>'kind' as kind, t.status, x.status as target
     from core.writes w left join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
     left join core.tasks x on x.workspace_id = w.workspace_id and w.args->>'issue' ~ '^[A-Za-z]+-[0-9]+$' and x.number = regexp_replace(w.args->>'issue', '^.*-', '')::int
     where w.state = 'unknown' and w.origin->>'kind' = 'import' and w.wait_task is not null order by w.created_at`,
  );
  let settled = 0;
  let kept = 0;
  for (const raw of rows) {
    const ws = WorkspaceId.parse(raw.workspace_id);
    const r = Row.parse({ ...raw, kind: raw.kind ?? "" });
    try {
      const v = await judge(r, d.facts);
      if (!v) {
        kept++;
        continue;
      }
      await d.store.tx(async (tx) => {
        const s = await d.writes.settleUnknown(tx, ws, r.id, v.outcome, v.proof);
        // Someone else's word got there first: nothing left to settle.
        if ("kind" in s) return;
        if (s.waitTask) await close({ ...d.work, tx, ws }, s.waitTask, "done", { kind: "system" }, { key: `import:doubt:${r.id}`, item: `import:doubt:${r.id}` });
        settled++;
      });
    } catch (err) {
      // One vendor's failed lookup never holds up the other doubts; the next pass reads this one again.
      console.error(`cutover: settling the delivery of ${r.id} failed`, err);
      kept++;
    }
  }
  return { settled, kept };
}

const Pull = z.looseObject({ number: z.number().int(), state: z.string(), merged_at: z.string().nullable().optional(), head: z.looseObject({ ref: z.string(), sha: z.string().optional() }).optional() });

/** Pull-request facts over GitHub's REST with the install's own read credential for a repository (the caller names it); an answer it cannot read throws. */
export function githubDoubtFacts(d: { credential(repo: string): Promise<string>; fetchImpl?: typeof fetch; api?: string }): DoubtFacts {
  const f = d.fetchImpl ?? fetch;
  const api = d.api ?? "https://api.github.com";
  const get = async (repo: string, path: string): Promise<{ status: number; json: unknown }> => {
    const token = await d.credential(repo);
    const res = await f(`${api}/repos/${repo}${path}`, {
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aidenhq" },
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, json: await res.json().catch(() => undefined) };
  };
  // A repository the credential cannot see answers 404 to everything under it (an App not installed, the sign-in down), which is no
  // proof that a pull request is missing: the repository is read first, and one that cannot be read is an error, never "none".
  const seen = async (repo: string) => {
    const r = await get(repo, "");
    if (r.status !== 200) throw new Error(`GitHub said ${r.status} for ${repo}: it cannot be read, so its pull requests are not known`);
  };
  const factOf = (p: z.infer<typeof Pull>): PullFact => ({ state: p.merged_at ? "merged" : p.state === "open" ? "open" : "closed", ...(p.head?.sha ? { head: p.head.sha } : {}) });
  return {
    async pull(repo, q) {
      await seen(repo);
      if ("number" in q) {
        const r = await get(repo, `/pulls/${q.number}`);
        if (r.status === 404) return { state: "none" };
        if (r.status !== 200) throw new Error(`GitHub said ${r.status} for ${repo}#${q.number}`);
        return factOf(Pull.parse(r.json));
      }
      // The head filter finds a closed or merged pull request after its branch is gone, as it keeps the head's label.
      const r = await get(repo, `/pulls?state=all&per_page=5&head=${encodeURIComponent(`${repo.split("/")[0]}:${q.branch}`)}`);
      if (r.status !== 200) throw new Error(`GitHub said ${r.status} for ${repo}'s pull requests on ${q.branch}`);
      const found = z.array(Pull).parse(r.json).filter((p) => p.head?.ref === q.branch);
      return found[0] ? factOf(found[0]) : { state: "none" };
    },
  };
}
