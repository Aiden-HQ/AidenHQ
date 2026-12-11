import { z } from "zod";
import { TaskId, UserId, WorkspaceId, type Actor } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { close, createTask, type WorkDeps } from "../work/index.ts";
import type { Writes } from "../writes/index.ts";
import { listed } from "./idmap.ts";

// A write that may have been sent before the cutover is imported `unknown` and listed for the owner (one item, or a self-task in
// an older import). The owner cannot know either, so each is settled here from the system of record, keyed by the legacy kind the
// import kept in the write's origin: a pull request that exists, a merge that happened, a task closed, set, commented on or
// delegated as the write said. Only a doubt no proof settles stays the owner's. The pass reads every imported unknown write, so it
// settles a cutover's doubts however long ago they were imported.

export type PullState = "open" | "merged" | "closed" | "none";
/** A pull request as GitHub shows it now: its state and the head commit it has (absent for `none`). */
export type PullFact = { state: PullState; head?: string };
export type DoubtFacts = {
  /** The pull request `repo#number`, or the newest one whose head is `branch` (`none`: no pull request at all). */
  pull?(repo: string, q: { number: number } | { branch: string }): Promise<PullFact>;
  /** Whether commit `sha` is `head` or one of its ancestors in `repo`. */
  contains?(repo: string, sha: string, head: string): Promise<boolean>;
};

const Row = z.object({ id: z.string(), workspace_id: z.string(), task_id: z.string().nullable(), created_at: z.coerce.date(), kind: z.string(), args: z.unknown(), status: z.string().nullable() });
const Remaining = z.object({ workspace_id: z.string(), id: z.string(), connection: z.string(), tool: z.string(), task_number: z.coerce.number().nullable(), kind: z.string(), legacy: z.string() });
const Finish = z.object({ issue: z.string().optional(), comment: z.string().optional() });
const SetStatus = z.object({ issue: z.string().optional(), status: z.string().min(1) });
const Comment = z.object({ issue: z.string().optional(), body: z.string(), reopen: z.boolean().optional() });
const Delegate = z.object({ parent: z.string().optional(), title: z.string().min(1), agent: z.string().min(1), wait: z.boolean().optional() });
/** A comment this long, at least, is distinctive enough to stand for itself anywhere (a short one counts only on its named task). */
const COMMENT_PROOF_MIN = 40;
const SYSTEM: Actor = { kind: "system" };
const UNCERTAIN_MARKER = "import:uncertain";
const UNCERTAIN_TITLE = "Move to the new core: writes with an unknown outcome";
const UNCERTAIN_TASK = "import:uncertain-task";
const KERNEL = "data/kernel/kernel.db";
const BEGIN = "<!-- import:uncertain:begin -->";
const END = "<!-- import:uncertain:end -->";

/** The imported tasks as their writes named them: a legacy identifier by the number the import kept, Paperclip's id by the import's map. */
type Tasks = {
  /** The task a legacy `issue` (an identifier, `<prefix>-<number>`, or Paperclip's id) became, else the write's own; undefined when unknown. */
  resolve(r: z.infer<typeof Row>, issue: string | undefined): Promise<{ id: string; status: string } | undefined>;
  /** A comment holding all of `text`, posted no earlier than a day before `since` (the write's own time), exists (on `task` when named). */
  comment(ws: string, text: string, since: Date, task?: string): Promise<boolean>;
  /** A child of `parent` with this title, assigned to the agent of this key or name, exists. */
  child(ws: string, parent: string, title: string, agent: string): Promise<boolean>;
};

function storeTasks(store: Store): Tasks {
  const one = async (sql: string, args: unknown[]): Promise<unknown> => (await store.pool.query(sql, args)).rows[0];
  return {
    async resolve(r, issue) {
      const Found = z.object({ id: z.string(), status: z.string() }).optional();
      if (issue === undefined) return r.task_id ? Found.parse(await one("select id::text, status from core.tasks where workspace_id = $1 and id = $2", [r.workspace_id, r.task_id])) : undefined;
      // An imported task keeps its Paperclip number, and only one company's issues are imported: `<prefix>-<n>` is task n, unless the
      // prefix is a company the import dropped (listed in its report). Paperclip's own id maps through the import's map.
      const ident = /^([A-Za-z][A-Za-z0-9]*)-(\d{1,9})$/.exec(issue);
      if (ident) {
        if (await one("select 1 from cutover.report where workspace_id = $1 and kind = 'company' and ref = $2", [r.workspace_id, ident[1]])) return undefined;
        return Found.parse(await one("select t.id::text, t.status from core.tasks t join cutover.idmap m on m.workspace_id = t.workspace_id and m.kind = 'task' and m.new_id = t.id::text where t.workspace_id = $1 and t.number = $2", [r.workspace_id, Number(ident[2])]));
      }
      return Found.parse(await one("select t.id::text, t.status from cutover.idmap m join core.tasks t on t.workspace_id = m.workspace_id and t.id::text = m.new_id where m.workspace_id = $1 and m.kind = 'task' and m.legacy_id = $2", [r.workspace_id, issue]));
    },
    async comment(ws, text, since, task) {
      // An older comment of the same words is not this write's effect: only one posted around the write's time or after counts.
      return Boolean(await one(`select 1 from core.comments where workspace_id = $1 and strpos(body, $2) > 0 and at >= $3::timestamptz - interval '1 day'${task ? " and task_id::text = $4" : ""} limit 1`, task ? [ws, text, since, task] : [ws, text, since]));
    },
    async child(ws, parent, title, agent) {
      return Boolean(await one("select 1 from core.tasks t join core.agents a on a.workspace_id = t.workspace_id and a.id = t.assignee_agent_id where t.workspace_id = $1 and t.parent_id::text = $2 and t.title = $3 and (a.key = $4 or lower(a.name) = lower($4)) limit 1", [ws, parent, title, agent]));
    },
  };
}
const Pushes = z.object({ only: z.array(z.object({ repo: z.string(), branch: z.string(), sha: z.string().optional() })).min(1) });
const Merges = z.object({ prs: z.array(z.object({ repo: z.string(), number: z.number().int(), head: z.string().optional() })).min(1) });

type Verdict = { outcome: "delivered" | "failed"; proof: string } | undefined;

/** `delivered` when every state is `yes`, `failed` when none is, else undecided: a partly applied write is the owner's to look at. */
function all<T>(states: T[], yes: (s: T) => boolean, said: { yes: string; no: string }): Verdict {
  if (states.every(yes)) return { outcome: "delivered", proof: said.yes };
  if (!states.some(yes)) return { outcome: "failed", proof: said.no };
  return undefined;
}

async function judge(r: z.infer<typeof Row>, facts: DoubtFacts, tasks: Tasks): Promise<Verdict> {
  switch (r.kind) {
    case "github.pr": {
      const a = Pushes.safeParse(r.args);
      if (!a.success || !facts.pull) return undefined;
      // A pull request on the branch whose head holds the commit this write published (the agent may have pushed fixes since): a pull
      // request that was already there before a republish proves nothing about this one. No pull request proves nothing either: the
      // publisher pushes the branch before it opens the pull request, so the push may have landed.
      const got = await Promise.all(a.data.only.map(async (p) => ({ p, f: (await facts.pull?.(p.repo, { branch: p.branch })) ?? { state: "none" as const } })));
      for (const { p, f } of got) {
        if (f.state === "none" || !p.sha || !f.head || !facts.contains || !(await facts.contains(p.repo, p.sha, f.head))) return undefined;
      }
      return { outcome: "delivered", proof: "each branch's pull request holds the published commit" };
    }
    case "github.merge": {
      const a = Merges.safeParse(r.args);
      if (!a.success || !facts.pull) return undefined;
      // A merge is bound to the head it was approved at: a pull request merged at another head is not this write's effect.
      const got = await Promise.all(a.data.prs.map(async (p) => ({ p, f: (await facts.pull?.(p.repo, { number: p.number })) ?? { state: "none" as const } })));
      if (got.some(({ p, f }) => f.state === "merged" && p.head && f.head !== p.head)) return undefined;
      return all(got.map(({ f }) => f.state), (s) => s === "merged", { yes: "each pull request is merged", no: "none of its pull requests is merged" });
    }
    // A finish closes its task with its summary: the task done and that summary on it (a task closed another way proves nothing).
    case "paperclip_tasks.task_finish": {
      const a = Finish.safeParse(r.args);
      if (!a.success) return undefined;
      const t = await tasks.resolve(r, a.data.issue);
      const said = a.data.comment?.trim();
      if (t?.status !== "done" || !said) return undefined;
      return (await tasks.comment(r.workspace_id, said, r.created_at, t.id)) ? { outcome: "delivered", proof: "the task is done with its summary" } : undefined;
    }
    // The task stands in the status the write set (a later move away proves nothing either way).
    case "paperclip_tasks.task_set_status": {
      const a = SetStatus.safeParse(r.args);
      if (!a.success) return undefined;
      const t = await tasks.resolve(r, a.data.issue);
      return t?.status === a.data.status ? { outcome: "delivered", proof: `the task is ${a.data.status}` } : undefined;
    }
    // The whole comment is there: on its task when the write named one that resolves, else anywhere when it is long enough to be its own.
    case "paperclip_tasks.task_comment": {
      const a = Comment.safeParse(r.args);
      const text = a.data?.body.trim() ?? "";
      // A comment that also reopens a closed task may have landed without its reopen: no proof of both, no settling.
      if (!a.success || a.data.reopen || (text.length < COMMENT_PROOF_MIN && a.data.issue === undefined)) return undefined;
      const t = a.data.issue === undefined ? undefined : await tasks.resolve(r, a.data.issue);
      if (a.data.issue !== undefined && !t) return undefined;
      return text && (await tasks.comment(r.workspace_id, text, r.created_at, t?.id)) ? { outcome: "delivered", proof: "the comment is on the task" } : undefined;
    }
    // The delegated task exists: a child of its parent (the write's own task by default) with its title, assigned to the agent it named.
    case "paperclip_tasks.task_delegate": {
      const a = Delegate.safeParse(r.args);
      // A delegation that also made its parent wait may have filed the child without the wait: no proof of both, no settling.
      if (!a.success || a.data.wait) return undefined;
      const parent = await tasks.resolve(r, a.data.parent);
      return parent && (await tasks.child(r.workspace_id, parent.id, a.data.title, a.data.agent)) ? { outcome: "delivered", proof: "the delegated task exists" } : undefined;
    }
    default:
      return undefined;
  }
}

const uncertainBody = (rows: z.infer<typeof Remaining>[]): string => {
  const lines = rows.map((r) => `- \`${r.connection}.${r.tool}\` (${r.kind}, legacy record ${r.legacy})${r.task_number === null ? "" : ` on T-${r.task_number}`}: its outcome is unknown — [open the exact request and record whether it arrived](#/approvals/${r.id})`);
  return [BEGIN,
    `${rows.length} write${rows.length === 1 ? "" : "s"} made before the move to the new core may or may not have reached ${rows.length === 1 ? "its vendor" : "their vendors"}. None of them was sent again, and none will be.`,
    "",
    "Each is recorded as unknown. Open its card to see the exact stored request (whatever its place in Agents › Decisions) and record whether it arrived. Nothing is re-sent automatically: if one did not arrive, ask for it again on its task. This item closes when every write has an outcome; closed before then, it stays closed, and a later proof still settles the write.",
    "",
    ...lines,
    END,
  ].join("\n");
};

/** Replace only the generated list, keeping notes the owner wrote outside it; a deleted end marker still leaves one list. */
const refreshedBody = (current: string, rows: z.infer<typeof Remaining>[]): string => {
  const body = uncertainBody(rows);
  const begin = current.indexOf(BEGIN);
  if (begin < 0) return `${current}\n\n${body}`;
  const end = current.indexOf(END);
  return `${current.slice(0, begin)}${body}${end > begin ? current.slice(end + END.length) : ""}`;
};

type Query = (sql: string, args: unknown[]) => Promise<{ rows: unknown[] }>;

/** The imported writes still unknown: durable provenance, never a self-task, because an import files none. A resumed imported send is a new one. */
async function remaining(query: Query, ws: WorkspaceId): Promise<z.infer<typeof Remaining>[]> {
  const { rows } = await query(
    `select w.workspace_id, w.id, w.connection, w.tool, t.number as task_number,
            w.origin->'request'->>'kind' as kind, w.origin->>'legacy' as legacy
     from core.writes w left join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
     where w.workspace_id = $1 and w.state = 'unknown' and w.origin->>'kind' = 'import' and w.origin->'request'->>'plan' = 'delivery' and w.effect_key like 'import:write:%'
     order by w.created_at, w.id`,
    [ws],
  );
  return rows.map((r) => Remaining.parse(r));
}

async function syncUncertain(d: { store: Store; work: WorkDeps }, tx: Tx, ws: WorkspaceId, rows: z.infer<typeof Remaining>[]): Promise<void> {
  const open = await tx.query(
    `select t.id, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
       join cutover.obligations o on o.workspace_id = t.workspace_id and o.task_id = t.id and o.disposition = 'imported' and o.key like $3
    where t.workspace_id = $1 and m.marker = $2 and t.status not in ('done', 'cancelled') order by t.number desc limit 1 for no key update of t`,
    [ws, UNCERTAIN_MARKER, `${UNCERTAIN_TASK}%`],
  );
  const current = open.rows[0] ? z.object({ id: TaskId, body: z.string().nullable() }).parse(open.rows[0]) : undefined;
  if (!rows.length) {
    if (current) await close({ ...d.work, tx, ws }, current.id, "done", SYSTEM);
    return;
  }
  const body = uncertainBody(rows);
  if (current) {
    const next = refreshedBody(current.body ?? "", rows);
    if (next !== current.body) await tx.query("update core.tasks set body = $3, updated_at = now() where workspace_id = $1 and id = $2", [ws, current.id, next]);
    return;
  }
  const owner = UserId.optional().parse((await tx.query("select id from core.users where workspace_id = $1 and role = 'owner' order by created_at limit 1", [ws])).rows[0]?.id);
  // Without an owner there is no one to file the item with: the import report still lists every record.
  if (!owner) return void (await listed(tx, ws, "tail", { kind: "uncertain-writes", ref: "no-owner", why: `${rows.length} uncertain writes listed in the import report: no owner to file one item with` }));
  // The key is the oldest unproven write. An item the owner closed while that write was still unknown is dismissed: it is not filed again.
  // One closed after its writes were proven (the system closes it) does not hide a later write.
  const oldest = rows[0];
  if (!oldest) return;
  const dismissed = await tx.query(
    `select 1 from cutover.obligations o join core.tasks t on t.workspace_id = o.workspace_id and t.id = o.task_id
     where o.workspace_id = $1 and o.key like $2 and t.status in ('done', 'cancelled')
       and exists (select 1 from unnest($3::text[]) k where o.key = k or o.key like k || ':%') limit 1`,
    [ws, `${UNCERTAIN_TASK}%`, rows.map((r) => `${UNCERTAIN_TASK}:${r.id}`)],
  );
  if (dismissed.rows.length) return;
  const task = await createTask({ ...d.work, tx, ws }, {
    title: UNCERTAIN_TITLE,
    body,
    assignee: { user: owner },
    markers: [UNCERTAIN_MARKER],
    by: SYSTEM,
    authority: "owner",
    effect: { key: `${UNCERTAIN_MARKER}:${oldest.id}`, item: UNCERTAIN_MARKER },
  });
  await tx.query("update core.tasks set labels = array_append(labels, 'needs-response') where workspace_id = $1 and id = $2 and not ('needs-response' = any(labels))", [ws, task]);
  await tx.query(
    "insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id, payload) values ($1, $2, $3, $4, 'imported', $5, $6) on conflict do nothing",
    [ws, `${UNCERTAIN_TASK}:${oldest.id}`, KERNEL, "records.uncertain", task, "{}"],
  );
}

/** One owner item per workspace, built from what no proof settled; an open one is refreshed, and one with nothing left is closed. */
async function syncUncertainItems(d: { store: Store; work: WorkDeps }): Promise<void> {
  // Which workspaces to visit: those with an open item and those with an unproven write. The item's own list is read inside its transaction.
  const pending = await d.store.pool.query(
    `select distinct w.workspace_id::text as workspace_id from core.writes w
     where w.state = 'unknown' and w.origin->>'kind' = 'import' and w.origin->'request'->>'plan' = 'delivery' and w.effect_key like 'import:write:%'`,
  );
  const open = await d.store.pool.query(
    `select distinct t.workspace_id::text as workspace_id from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id
       join cutover.obligations o on o.workspace_id = t.workspace_id and o.task_id = t.id and o.disposition = 'imported' and o.key like $2
     where m.marker = $1 and t.status not in ('done', 'cancelled')`,
    [UNCERTAIN_MARKER, `${UNCERTAIN_TASK}%`],
  );
  const workspaces = new Set([...pending.rows, ...open.rows].map((r) => z.string().parse(r.workspace_id)));
  for (const raw of workspaces) {
    const ws = WorkspaceId.parse(raw);
    try {
      await d.store.tx(async (tx) => {
        const rows = await remaining((sql, args) => tx.query(sql, args), ws);
        await syncUncertain(d, tx, ws, rows);
      });
    } catch (err) {
      // One workspace's failure never stops another's item from being refreshed or closed; the next pass retries this one.
      console.error(`cutover: syncing uncertain writes for ${ws} failed`, err);
    }
  }
}

/**
 * Settles each imported write whose delivery is unknown that the system of record proves, closing the self-task that held it when
 * one does. One that cannot be read (a vendor down, no code host) stays unknown and is tried again by the next pass. After the
 * pass, the single owner item lists exactly what remains.
 */
export async function settleDoubts(d: { store: Store; writes: Writes; work: WorkDeps; facts: DoubtFacts }): Promise<{ settled: number; kept: number }> {
  const { rows } = await d.store.pool.query(
    `select w.workspace_id, w.id, w.task_id::text as task_id, w.created_at, w.args, w.origin->'request'->>'kind' as kind, t.status
     from core.writes w left join core.tasks t on t.workspace_id = w.workspace_id and t.id = w.task_id
     where w.state = 'unknown' and w.origin->>'kind' = 'import' and w.origin->'request'->>'plan' = 'delivery' and w.effect_key like 'import:write:%' order by w.created_at`,
  );
  const tasks = storeTasks(d.store);
  let settled = 0;
  let kept = 0;
  for (const raw of rows) {
    const ws = WorkspaceId.parse(raw.workspace_id);
    const r = Row.parse({ ...raw, kind: raw.kind ?? "" });
    try {
      const v = await judge(r, d.facts, tasks);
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
  await syncUncertainItems(d);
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
    async contains(repo, sha, head) {
      if (sha === head) return true;
      // GitHub's compare: `head` is the commit or ahead of it exactly when the commit is in its history.
      const r = await get(repo, `/compare/${encodeURIComponent(sha)}...${encodeURIComponent(head)}`);
      if (r.status === 404) return false;
      if (r.status !== 200) throw new Error(`GitHub said ${r.status} comparing ${repo} ${sha.slice(0, 12)}...${head.slice(0, 12)}`);
      const status = z.looseObject({ status: z.string() }).parse(r.json).status;
      return status === "ahead" || status === "identical";
    },
  };
}
