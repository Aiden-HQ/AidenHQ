import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CodeSessionSpec, SessionRow } from "../../launcher/protocol.ts";
import { append } from "../events/index.ts";
import { isMap, refuse, SandboxId, TaskId, WorkspaceId, type AttemptRef, type Refusal } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { writeDigest } from "@aidenhq/core-sdk";
import type { Executor, ToolCall } from "../writes/index.ts";
import type { LauncherClient } from "./client.ts";
import { repoParts, scopeRefusal, type CodeHost, type OpenPull } from "./codehost.ts";
import { stagedRef, type GitCache } from "./git.ts";
import { applyLibrary, filesOf, LIBRARY, LibraryArgs, refused, routineModule } from "./library.ts";
import { changeRefusal, pinChange, proposeModule, ProposePrepared, runningPin } from "./propose.ts";
import { publishApp, PublishArgs, type OwnerTickets, type PublishDeps } from "./publish-app.ts";
import { publishParts, type Branch, type Part, type Ship } from "./publish.ts";
import { CODE, CodeResult } from "./session.ts";

// `code.push`: a collected session's head onto its branch, through the write record [R:core.box-no-credentials]. The
// box never held a credential: the kernel fetches the session's final state from the run folder, checks it, and pushes
// it itself as a fast-forward of the tip it checked. `code.publish` is the same push of a branch an agent's own run (ADR 0024)
// uploaded from its computer (`aidenhq publish`, the box route's `publish`): only where the head comes from differs. `prepare` binds exactly what is pushed into the write's digest; `execute`
// re-reads every fact right before sending and lands only on the tip it checked; `status` proves delivery only by the
// remote branch standing at the head.

// What a branch's open PRs say about who owns it: 3b's code host and Ship bind this from their records.
export type PublishFacts = { facts(repo: string, branch: string, task: TaskId): Promise<{ handoff?: boolean; adopted?: boolean; ship?: Ship }> };
// The install's repos: the agents orgs, the product and instance repos, the requester's platform role, and where
// security fixes may open PRs (a Maintainer entry's `security_prs`; unset for a repo it does not list).
export type PushScope = {
  listed(repo: string): boolean;
  agentsOrgs(): string[];
  instanceRepo(): string | undefined;
  productRepo(): string | undefined;
  platform(agent: string): boolean;
  securityPrs(repo: string): boolean | undefined | Promise<boolean | undefined>;
  // The tools (`connection.tool`) the loaded modules' `publish_scope` names as holding scoped work (the security module's
  // `security.finding_verdict`); none declared, no work is scoped.
  holderTools(): string[];
};
// `pin`: puts the instance's local module at a landed commit (its pinned source), answering the problem when it can't.
// `app`: what an app's code from the owner's Claude (`code.publish_app`) needs besides the code host: the pull request side and the app starter.
export type PushDeps = { store: Store; git: GitCache; codeHost: CodeHost; launcher: LauncherClient; facts: PublishFacts; scope: PushScope; pin?: (name: string, sha: string, current?: () => Promise<boolean>) => Promise<string | undefined>; app?: Pick<PublishDeps, "pulls" | "starter" | "published"> & { tickets: OwnerTickets } };
const isProposal = (tool: string) => tool === "propose_module" || tool === "library_change" || tool === "apply";
// A library change and an apply take effect once the module is pinned at the commit that landed.
const pins = (tool: string) => tool === "library_change" || tool === "apply";

// `pin_module`: a local module put at the instance main's commit for it, landing nothing: main already holds the files (a commit
// made straight to main, or an agent's propose_module). `change` is what the pin changes in what runs, for the reviewer.
// A local module name as the pin loader takes one (modhost/fetch.ts).
const PinArgs = z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/) }).strict();
const PinPrepared = z.object({ name: z.string(), repo: z.string(), branch: z.string(), sha: z.string(), from: z.string().nullable(), change: z.string() }).strict();

const MAX_DEPTH = 25;
const PushArgs = z.object({ session: SandboxId }).strict();
// `head`: the commit the caller uploaded; a later upload of the branch in between refuses the call rather than push that one.
const BoxPublishArgs = z.object({ repo: z.string().min(1).max(200), branch: z.string().min(1).max(200), head: z.string().regex(/^[0-9a-f]{40}$/) }).strict();
const PUSH_TOOLS = new Set(["push", "push_reviewed", "publish", "publish_reviewed"]);
const isBoxPublish = (tool: string) => tool === "publish" || tool === "publish_reviewed";
// A reviewed push carries the diff it publishes, so the reviewer reads the code itself; `cut` marks one past DIFF_MAX.
// `bases`: what the change was measured against (the default branch's merge base, null for the empty tree, and the
// branch's tip), bound so a moved base re-decides rather than sends what nobody reviewed.
const Prepared = z.object({ session: SandboxId, repo: z.string(), branch: z.string(), head: z.string(), remoteBefore: z.string().nullable(), bases: z.array(z.string().nullable()), workflows: z.boolean(), reviewed: z.boolean(), diff: z.string().optional() }).strict();
const WriteRow = z.object({ task_id: z.string().nullable(), agent_id: z.string().nullable(), connection: z.string(), tool: z.string(), account: z.string().nullable(), args: z.unknown(), rendered: z.unknown().nullable(), digest: z.string() });
const Row = z.object({ state: z.string(), task_id: z.string().nullable(), agent_id: z.string().nullable(), untrusted: z.boolean(), spec: z.unknown(), code_result: z.unknown().nullable(), result: z.unknown().nullable(), number: z.coerce.number() });
const Checkpoint = z.object({ checkpoint: z.number().int().nonnegative() });
const TaskRow = z.object({ parent_id: z.string().nullable(), created_by: z.unknown(), assignee_agent_id: z.string().nullable() });
const WORKFLOWS = /(^|\/)\.github\/workflows\//;
const BUNDLE_MAX = 2 * 1024 ** 3;
// The most diff a reviewed push carries; a larger one is refused rather than reviewed in part.
const DIFF_MAX = 150_000;
// Everything before the send must finish in this, so with git's own ten-minute limit no push starts or runs past the
// write record's fifteen-minute claim recovery.
const PREFLIGHT_MS = 4 * 60_000;

// Phase 6's default: an open PR on the branch has an owner nobody can verify until 3b binds the port, so any push onto it
// is refused as legacy refuses it without Ship.
export function openPrFacts(codeHost: CodeHost): PublishFacts {
  return { facts: async (repo, branch) => unverifiedFacts(await codeHost.openPulls(repo, branch), branch) };
}
/** What the open PRs on a branch say with nobody vouching for them: the first one refuses any push onto it. */
export function unverifiedFacts(open: OpenPull[], branch: string): Awaited<ReturnType<PublishFacts["facts"]>> {
  const n = open[0]?.number;
  return n === undefined ? {} : { ship: { number: n, generation: 0, expected: "", branch } };
}

// A push lands on the session's own repo and branch; one onto a PR whose head lives elsewhere is 3b's.
function headElsewhere(facts: Awaited<ReturnType<PublishFacts["facts"]>>, repo: string, branch: string): Refusal | undefined {
  const s = facts.ship;
  if (!s || !((s.headRepo && s.headRepo.toLowerCase() !== repo.toLowerCase()) || (s.headRef !== undefined && s.headRef !== branch))) return undefined;
  return refuse("ship_fork", `that PR's head is ${s.headRepo ?? repo} \`${s.headRef ?? branch}\`, not this session's branch: nothing was pushed`);
}

// Scoped work (legacy security-prs.ts) publishes only where the owner said security fixes open PRs, whatever the publish
// facts say: a task created or held, itself or an ancestor, by an agent granted a loaded module's `publish_scope` holder
// tool. The holders and the task chain are read from core tables; `code.push` and the code host's PR writes both ask it.
// `listed` is `scope.securityPrs(repo)`, asked before the transaction: it may be a call to a module's worker.
/** Whether security fixes may open PRs on `repo`: its Maintainer entry's answer (`listed`), else whether it is in an agents org. The security scan's scope uses the same rule. */
export function securityPrsOpen(repo: string, listed: boolean | undefined, agentsOrgs: string[]): boolean {
  return listed ?? agentsOrgs.some((o) => o.toLowerCase() === repo.split("/")[0]?.toLowerCase());
}

export async function publishScopeRefusal(tx: Tx, ws: WorkspaceId, task: TaskId, repo: string, scope: Pick<PushScope, "agentsOrgs" | "holderTools">, listed: boolean | undefined): Promise<Refusal | undefined> {
  if (securityPrsOpen(repo, listed, scope.agentsOrgs())) return undefined;
  const scoped = await scopedWork(tx, ws, task, scope);
  if (scoped !== true) return scoped || undefined;
  return listed === undefined
    ? refuse("repo_not_maintained", `Security fix PRs are off for ${repo}: ${closedBecause(repo, listed)}. Report the verified finding to the owner privately instead, with no branch or PR`)
    : refuse("security_prs_off", `Security fix PRs are off for ${repo}: ${closedBecause(repo, listed)}. Report the verified finding to the owner privately instead, with no branch or PR`);
}

// Which of the two it is, so nobody acts on the wrong one: the owner's setting says no (or couldn't be read just now), or the
// repo is in no Maintainer entry at all, so no setting covers it.
const closedBecause = (repo: string, listed: boolean | undefined) =>
  listed === undefined
    ? `${repo} is not one of the Maintainer's repositories, so no "Security fixes open PRs" setting covers it`
    : `its Maintainer setting "Security fixes open PRs" is off (or the Maintainer couldn't be asked just now)`;

/** The repos of `repos` whose security fix PRs are off, when `task` (or an ancestor) is security-scoped work; none otherwise. */
export async function securityPrsOff(tx: Tx, at: { ws: WorkspaceId; task: TaskId }, repos: { repo: string; listed: boolean | undefined }[], scope: Pick<PushScope, "agentsOrgs" | "holderTools">): Promise<string[]> {
  const off = [...new Set(repos.filter((r) => !securityPrsOpen(r.repo, r.listed, scope.agentsOrgs())).map((r) => r.repo))];
  return off.length && (await scopedWork(tx, at.ws, at.task, scope)) === true ? off : [];
}

export const securityPrsWords = (off: string[], repos: { repo: string; listed: boolean | undefined }[]): string =>
  `Security fix PRs are off for ${off.map((repo) => `${repo} (${closedBecause(repo, repos.find((r) => r.repo === repo)?.listed)})`).join("; ")}. For ${off.length === 1 ? "that repository" : "those repositories"}, report the verified finding to the owner privately instead, with no GitHub issue, comment, branch or PR; work in any other repository named by the task goes ahead as usual`;

/**
 * Legacy's "Before you build" words for the repos a task names (security-prs.ts `refusal`): why a push or PR on any of them is
 * refused for this task's work, told before it builds. Undefined when none is, or when the task's chain can't be read.
 */
export async function securityPrsNote(tx: Tx, at: { ws: WorkspaceId; task: TaskId }, repos: { repo: string; listed: boolean | undefined }[], scope: Pick<PushScope, "agentsOrgs" | "holderTools">): Promise<string | undefined> {
  const off = await securityPrsOff(tx, at, repos, scope);
  return off.length ? securityPrsWords(off, repos) : undefined;
}

// Whether work on `task` is scoped: it, or an ancestor, was created or is held by an agent granted a holder tool. A chain too
// deep or looping refuses.
async function scopedWork(tx: Tx, ws: WorkspaceId, task: TaskId, scope: Pick<PushScope, "holderTools">): Promise<boolean | Refusal> {
  // The loaded modules' holder tools and every one ever declared: a holder module that is off or refused leaves its work scoped.
  const kept = (await tx.query("select holder_tool from core.publish_scopes where workspace_id = $1", [ws])).rows.map((r) => String(r.holder_tool));
  const tools = [...new Set([...scope.holderTools(), ...kept])];
  if (!tools.length) return false;
  // Granted now, or ever granted while the rule was declared (a retracted grant still scopes its holder's work).
  const holders = new Set(
    (
      await tx.query(
        "select agent_id from core.grants where workspace_id = $1 and connection || '.' || tool = any($2::text[]) union select agent_id from core.publish_scope_holders where workspace_id = $1 and holder_tool = any($2::text[])",
        [ws, tools],
      )
    ).rows.map((r) => String(r.agent_id)),
  );
  if (!holders.size) return false;
  const seen = new Set<string>();
  for (let id: string | null = task; id; ) {
    if (seen.has(id) || seen.size >= MAX_DEPTH) return refuse("security_prs_off", `task ${task}'s parent chain is over ${MAX_DEPTH} deep or loops: nothing was published`);
    seen.add(id);
    const found: { rows: unknown[] } = await tx.query("select parent_id, created_by, assignee_agent_id from core.tasks where workspace_id = $1 and id = $2", [ws, id]);
    const t: z.infer<typeof TaskRow> | undefined = TaskRow.safeParse(found.rows[0]).data;
    if (!t) break;
    const creator = z.object({ kind: z.literal("agent"), agent: z.string() }).safeParse(t.created_by).data?.agent;
    if ((creator && holders.has(creator)) || (t.assignee_agent_id && holders.has(t.assignee_agent_id))) return true;
    id = t.parent_id;
  }
  return false;
}

export function codePush(d: PushDeps): { prepare(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown } | Refusal>; executor: Executor } {
  const { store, git } = d;

  // What a push publishes: its repo and branch, the head, its task, and how the head reaches the kernel's cache (`load`).
  type Source = { repo: string; branch: string; head: string; number: number; task: TaskId; load(): Promise<Refusal | undefined> };

  // The run (a coding session, or an agent's own run) as the attempt may push from it: its own and trusted.
  async function run(tx: Tx, ws: WorkspaceId, id: string, ref: { task: string; agent: string }): Promise<z.infer<typeof Row> | Refusal> {
    const { rows } = await tx.query(
      `select s.state, s.task_id, s.agent_id, s.spec, s.code_result, s.result, t.number,
              (s.untrusted or exists (select 1 from core.code_untrusted u where u.workspace_id = s.workspace_id and u.task_id = s.task_id)) as untrusted
       from core.sandboxes s join core.tasks t on t.workspace_id = s.workspace_id and t.id = s.task_id
       where s.workspace_id = $1 and s.id = $2 and s.kind = 'session'`,
      [ws, id],
    );
    const row = rows[0] ? Row.parse(rows[0]) : undefined;
    if (!row || row.task_id !== ref.task || row.agent_id !== ref.agent) return refuse("not_your_session", "push names a finished session of this task, by this agent");
    if (row.untrusted) return refuse("untrusted_session", "untrusted session: its code ran from outside the repository and is never pushed");
    return row;
  }

  // A coding session's head: collected, with commits, its final state fetched from its run folder.
  async function session(ws: WorkspaceId, id: string, ref: { task: string; agent: string }): Promise<Source | Refusal> {
    const row = await store.tx((tx) => run(tx, ws, id, ref));
    if ("kind" in row) return row;
    const spec = CodeSessionSpec.safeParse(row.spec);
    if (row.state !== "collected" || !spec.success) return refuse("not_your_session", "push names a finished session of this task, by this agent");
    const code = CodeResult.parse(row.code_result);
    const cp = Checkpoint.safeParse(row.result);
    if (code.commits === 0 || !code.head || !cp.success) return refuse("nothing_to_push", "the session made no commits");
    const { repo, branch, base } = spec.data;
    const head = code.head;
    return { repo, branch, head, number: row.number, task: TaskId.parse(row.task_id), load: () => fetchHead(id, repo, base, cp.data.checkpoint, head) };
  }

  // An agent run's branch, as its computer last uploaded it for this repo (`stagedRef`): the run may still be going.
  async function uploaded(ws: WorkspaceId, id: string, ref: { task: string; agent: string }, repo: string, branch: string): Promise<Source | Refusal> {
    const row = await store.tx((tx) => run(tx, ws, id, ref));
    if ("kind" in row) return row;
    if (SessionRow.safeParse(row.spec).data?.mode !== "agent") return refuse("not_your_session", "code.publish publishes a branch from an agent's own run");
    try {
      repoParts(repo);
    } catch {
      return refuse("bad_args", `${repo.slice(0, 200)} is not a repository's owner/name`);
    }
    const at = stagedRef(id, branch);
    const head = await git.resolve(repo, at).catch(() => undefined);
    if (!head) return refuse("nothing_uploaded", `nothing of ${repo} \`${branch.slice(0, 200)}\` was uploaded from this run: publish it with \`aidenhq publish ${repo} <branch>\` in your computer`);
    // Already in the cache, staged by this run's upload: the fetch refreshes the remote's branches the publish rules read.
    const load = async () => {
      await git.fetch(repo);
      return (await git.resolve(repo, at)) === head ? undefined : refuse("state_mismatch", "the branch was uploaded again since: publish again");
    };
    return { repo, branch, head, number: row.number, task: TaskId.parse(row.task_id), load };
  }

  // The session's final state, from its run folder into the kernel's cache (`refs/aidenhq/push/<id>`, which the caller
  // drops): the head it reported, descending from the session's base.
  async function fetchHead(id: string, repo: string, base: string, checkpoint: number, head: string): Promise<Refusal | undefined> {
    const dir = mkdtempSync(join(tmpdir(), "ahq-push-"));
    try {
      const file = join(dir, "state.bundle");
      if (!(await d.launcher.save(id, `checkpoint/${checkpoint}/state.bundle`, BUNDLE_MAX, file))) return refuse("state_missing", "the session's final state is gone from its computer");
      await git.fetch(repo, base);
      if ((await git.importBundle(repo, file, id)) !== head) return refuse("state_mismatch", "the session's final state does not hold the head it reported");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return (await git.descends(repo, base, head)) ? undefined : refuse("not_descendant", "the session's head does not descend from its base");
  }

  // Everything the push decision reads, fresh: the repo still in scope, the session's head, the branch's tip, and the
  // publish rules over what the push changes, against the default branch (legacy's publish base) and the branch's tip.
  // `rules`: the same rules over fresh ownership facts, for the last look inside the push queue.
  type Plan = { remoteBefore: string | null; bases: (string | null)[]; files: string[]; diff: string; cut: boolean; parts: Part[]; rules(facts: Awaited<ReturnType<PublishFacts["facts"]>>): Part[] };
  async function plan(s: Source, agent: string): Promise<Plan | Refusal> {
    const { repo, branch, head } = s;
    const out = await scopeRefusal(repo, { codeHost: d.codeHost, listed: d.scope.listed }, { write: true });
    if (out) return refuse(out.code === "out_of_scope" ? "repo_out_of_scope" : out.code, out.why);
    const bad = await s.load();
    if (bad) return bad;
    const remoteBefore = (await git.resolve(repo, `refs/heads/${branch}`)) ?? null;
    if (remoteBefore && !(await git.descends(repo, remoteBefore, head))) return refuse("branch_moved", `${branch} moved to ${remoteBefore.slice(0, 12)}, which the session's head does not contain: continue the session from the remote head`);
    const facts = await d.facts.facts(repo, branch, s.task);
    const fork = headElsewhere(facts, repo, branch);
    if (fork) return fork;
    const defaultBranch = await d.codeHost.defaultBranch(repo);
    const mb = await git.mergeBase(repo, head, defaultBranch);
    const bases = [mb, ...(remoteBefore && remoteBefore !== mb ? [remoteBefore] : [])];
    const [own, defaultTip] = await Promise.all([git.publishes(repo, head, [mb], DIFF_MAX), git.resolve(repo, `refs/heads/${defaultBranch}`)]);
    // The branch's own earlier changes that the head no longer differs from the default branch in (put back as the default has
    // them) are still reviewed. Only paths the branch itself changed count: a merge of the default branch brings in changes
    // nobody on this branch wrote, which neither review nor size should carry.
    const earlier = remoteBefore ? (await git.publishes(repo, remoteBefore, [await git.mergeBase(repo, remoteBefore, defaultBranch)], 0)).files.filter((f) => !own.files.includes(f)) : [];
    // The paths always count for the publish rules; only the patch text is capped.
    const back = remoteBefore && earlier.length ? await git.publishes(repo, head, [remoteBefore], Math.max(0, DIFF_MAX - own.diff.length), earlier) : undefined;
    const changes = back ? { files: [...own.files, ...back.files], diff: own.diff + back.diff, cut: own.cut || back.cut } : own;
    const instanceRepo = d.scope.instanceRepo(), productRepo = d.scope.productRepo();
    const state = {
      agentsOrgs: d.scope.agentsOrgs(),
      ...(instanceRepo ? { instanceRepo } : {}),
      ...(productRepo ? { productRepo } : {}),
      requester: { platform: d.scope.platform(agent) },
      namespace: String(s.number),
    };
    const rules = (f: typeof facts): Part[] => publishParts({ repo, branch, files: changes.files, defaultBranch, empty: defaultTip === undefined, ...f }, state);
    return { remoteBefore, bases, ...changes, parts: rules(facts), rules };
  }

  // The run as it may be pushed now, and the security rule over its task: read again at the send boundary. `upload`: the
  // repo and branch an agent run's `code.publish` names; absent, `id` is a coding session.
  const standing = async (ws: WorkspaceId, id: string, owner: { task: string; agent: string }, upload?: { repo: string; branch: string }) => {
    const got = upload ? await uploaded(ws, id, owner, upload.repo, upload.branch) : await session(ws, id, owner);
    if ("kind" in got) return got;
    return (await securityRefusal(ws, got.task, got.repo)) ?? got;
  };

  const pushed = (ws: WorkspaceId, effectKey: string, task: string, body: object) =>
    store.tx((tx) => append(tx, ws, { source: "core", sourceId: `code.pushed:${effectKey}`, kind: "code.pushed", actor: { kind: "system" }, taskId: TaskId.parse(task), body }));

  const securityRefusal = async (ws: WorkspaceId, task: TaskId, repo: string) => {
    const listed = await d.scope.securityPrs(repo);
    return store.tx((tx) => publishScopeRefusal(tx, ws, task, repo, d.scope, listed));
  };

  const propose = proposeModule({ store, git, codeHost: d.codeHost, instanceRepo: d.scope.instanceRepo });
  const publish = d.app ? publishApp({ git, codeHost: d.codeHost, ...d.app, agentsOrgs: d.scope.agentsOrgs, productRepo: d.scope.productRepo, instanceRepo: d.scope.instanceRepo }) : undefined;

  // The stored request as authorized, by its id or its effect key: undefined when it is gone or no longer hashes to its
  // digest (a changed row is never sent and proves nothing).
  async function stored(ws: WorkspaceId, by: { writeId: string } | { effectKey: string }): Promise<z.infer<typeof WriteRow> | undefined> {
    const [col, v] = "writeId" in by ? ["id", by.writeId] : ["effect_key", by.effectKey];
    const { rows } = await store.pool.query(`select task_id, agent_id, connection, tool, account, args, rendered, digest from core.writes where workspace_id = $1 and ${col} = $2 and connection = $3`, [ws, v, CODE]);
    const row = WriteRow.safeParse(rows[0]);
    return row.success && writeDigest(row.data) === row.data.digest ? row.data : undefined;
  }

  // A task whose code ran from outside the repository publishes nothing, a proposal included [R:core.box-no-credentials].
  async function untrustedTask(ws: WorkspaceId, task: string): Promise<Refusal | undefined> {
    const { rowCount } = await store.pool.query("select 1 from core.code_untrusted where workspace_id = $1 and task_id = $2", [ws, task]);
    return rowCount ? refuse("untrusted_session", "this task ran code from outside the repository: it publishes nothing") : undefined;
  }

  // An agent's proposal follows its task's rules: a trusted task, and the security rule on the instance repo.
  async function agentProposalRefusal(ws: WorkspaceId, task: string): Promise<Refusal | undefined> {
    const untrusted = await untrustedTask(ws, task);
    if (untrusted) return untrusted;
    const repo = d.scope.instanceRepo();
    return repo ? securityRefusal(ws, TaskId.parse(task), repo) : undefined;
  }

  // An agent's skill, skill list or routine change: the `library` module at the instance's main with the change applied, as a proposal.
  async function libraryChange(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown } | Refusal> {
    if (!ref) return refuse("not_allowed", "a library change is an agent's, from its own task");
    const bad = await agentProposalRefusal(c.ws, ref.task);
    if (bad) return bad;
    const args = LibraryArgs.safeParse(c.args);
    if (!args.success) return refuse("bad_args", "pass { changes: [{ kind: skill | skills | routine_def, … }], why }");
    const who = (await store.pool.query("select key, module from core.agents where workspace_id = $1 and id = $2", [c.ws, ref.agent])).rows[0];
    if (!who) return refuse("unknown_agent", "no such agent");
    try {
      const repo = d.scope.instanceRepo();
      if (!repo || !(await d.codeHost.reachable(repo, { write: true }))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
      const { head } = await git.fetch(repo);
      const caller = { key: String(who.key), module: typeof who.module === "string" ? who.module : null };
      // A routine a local module of the caller's own declares (`<agent>-<key>`) is edited there; every other change is the library's.
      // One module per call: a batch that mixes routine modules, or a routine with a skill, is refused rather than split.
      const targets = new Set<string>();
      for (const ch of args.data.changes) {
        if (ch.kind !== "routine_def") { targets.add(LIBRARY); continue; }
        const target = await routineDefModule(caller, ch, repo, head);
        if (typeof target !== "string") return target;
        targets.add(target);
      }
      const [module = LIBRARY] = targets;
      if (targets.size !== 1) return refuse("one_module", "a library_change writes one module: send the routine change and the skill change as separate calls");
      const had = filesOf(await git.tree(repo, head, `modules/${module}`, 2_000_000), `modules/${module}`);
      if (refused(had)) return had;
      const built = applyLibrary(had, caller, args.data, module);
      if ("kind" in built) return built;
      return await propose.prepare(c.ws, { name: module, base: head, files: built.files, plan: built.plan }, true);
    } catch (e) {
      return refuse("proposal_unavailable", `the change could not be checked, so nothing was written: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    }
  }

  /** The module a routine_def change belongs to: the caller's own manifest at the instance's head decides, and nothing else of
   * that folder is read (a large or non-text file elsewhere in it is no reason to refuse a library change). A manifest that
   * is not YAML is refused rather than sent to the library, where a routine it declares would be duplicated. */
  async function routineDefModule(caller: { key: string; module: string | null }, ch: { kind: "routine_def"; key: string }, repo: string, head: string): Promise<string | Refusal> {
    if (!caller.module || caller.module === LIBRARY) return LIBRARY;
    const text = await git.blob(repo, head, `modules/${caller.module}/manifest.yaml`, 400_000).catch(() => "absent" as const);
    return routineModule(caller, ch.key, text === "absent" ? undefined : text.toString("utf8"));
  }

  // A local module pinned at what the instance's main holds for it, the change from its running pin bound for the reviewer.
  async function pinModule(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown } | Refusal> {
    if (!ref) return refuse("not_allowed", "a pin is an agent's, from its own task");
    const bad = await agentProposalRefusal(c.ws, ref.task);
    if (bad) return bad;
    const args = PinArgs.safeParse(c.args);
    if (!args.success) return refuse("bad_args", "pass { name }: the local module to pin at the instance's main");
    const { name } = args.data;
    try {
      const taken = (await store.pool.query("select tier from core.modules where workspace_id = $1 and name = $2 and tier <> 'local'", [c.ws, name])).rows[0];
      if (taken) return refuse("not_local", `${name} is a ${String(taken.tier)} module: only a local module is pinned from the instance repository`);
      const repo = d.scope.instanceRepo();
      if (!repo || !(await d.codeHost.reachable(repo))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
      const { head, defaultBranch } = await git.fetch(repo);
      if (!(await git.tree(repo, head, `modules/${name}`, 0))) return refuse("module_removed", `the instance's main has no modules/${name}/: a module is removed from the board's Modules page`);
      const change = await pinChange({ store, git }, { ws: c.ws, repo, name, to: head });
      if (!change.files.length) return refuse("nothing_to_pin", `${name} already runs what the instance's main holds for it`);
      return changeRefusal(change) ?? { args: PinPrepared.parse({ name, repo, branch: defaultBranch, sha: head, from: change.from, change: change.diff }) };
    } catch (e) {
      return refuse("pin_unavailable", `the pin could not be checked, so nothing changed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    }
  }

  // The reviewed pin, sent only while the module still runs what the review measured from and the commit is on main.
  async function sendPin(ws: WorkspaceId, p: z.infer<typeof PinPrepared>, task: string): ReturnType<Executor["execute"]> {
    const done = { outcome: "delivered" as const, result: { module: p.name, commit: p.sha } };
    try {
      const bad = await agentProposalRefusal(ws, task);
      if (bad) return { outcome: "failed", error: bad.why };
      const now = await runningPin(store, ws, p.name);
      if (now === p.sha) return done;
      if (now !== p.from) return { outcome: "failed", error: `${p.name} was pinned again since this pin was read, so what it reviewed is not what would run: pin again` };
      if (d.scope.instanceRepo() !== p.repo) return { outcome: "failed", error: "the instance repository changed since this pin was read: pin again" };
      const { defaultBranch } = await git.fetch(p.repo);
      const tip = await git.resolve(p.repo, `refs/heads/${p.branch}`);
      if (defaultBranch !== p.branch || !tip || !(await git.descends(p.repo, p.sha, tip))) return { outcome: "failed", error: `${p.sha.slice(0, 12)} is no longer on the instance's main: pin again` };
      const why = await pinAt(ws, p.name, p.sha, p.from);
      return why ? { outcome: "failed", error: `the module could not be pinned: ${why}` } : done;
    } catch (e) {
      return { outcome: "failed", error: `nothing was pinned: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}` };
    }
  }

  // Legacy's `aidenhq apply` of an instance-repository branch, for what core keeps there (a local module's files): the branch the run's
  // computer uploaded, on the instance's current main, changing one module's folder; the proposal is that folder at the branch's head.
  async function applyBranch(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown } | Refusal> {
    if (!ref?.box) return refuse("not_in_computer", "code.apply applies a branch from an agent's own run in its computer: run `aidenhq apply <org/repo> <branch>`");
    const args = BoxPublishArgs.safeParse(c.args);
    if (!args.success) return refuse("bad_args", "pass { repo, branch, head }");
    const bad = await agentProposalRefusal(c.ws, ref.task);
    if (bad) return bad;
    const { repo, branch, head } = args.data;
    const instance = d.scope.instanceRepo();
    if (!instance || repo.toLowerCase() !== instance.toLowerCase()) return refuse("not_instance_repo", `apply lands only on the instance repository${instance ? ` (${instance})` : ""}, not ${repo.slice(0, 200)}: other repositories are published`);
    try {
      if (!(await d.codeHost.reachable(instance, { write: true }))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
      const staged = await git.resolve(instance, stagedRef(ref.box.sandbox, branch));
      if (!staged) return refuse("nothing_uploaded", `nothing of ${instance} \`${branch.slice(0, 200)}\` was uploaded from this run: run \`aidenhq apply ${instance} <branch>\` in your computer`);
      if (staged !== head) return refuse("state_mismatch", "the branch was uploaded again since: apply again");
      const { head: tip } = await git.fetch(instance);
      if (!(await git.descends(instance, tip, head))) return refuse("base_moved", `${branch.slice(0, 200)} is not on the instance's main (${tip.slice(0, 12)}): \`aidenhq clone ${instance}\`, merge origin/main in, apply again`);
      const { files: changed } = await git.publishes(instance, head, [tip], DIFF_MAX);
      const names = new Set(changed.map((f) => /^modules\/([^/]+)\//.exec(f)?.[1] ?? ""));
      const [name = ""] = names;
      if (!changed.length) return refuse("nothing_to_apply", `${branch.slice(0, 200)} changes nothing the instance's main lacks`);
      if (names.size !== 1 || !name) return refuse("one_module", `apply lands the files of one local module (modules/<name>/…) at a time: this branch changes ${changed.slice(0, 5).join(", ").slice(0, 300)}${changed.length > 5 ? ", …" : ""}. Settings, agents, grants, routines and module switches are change_settings and change_authority`);
      if (name === LIBRARY) return refuse("use_library_change", "the library module is changed with library_change, which checks whose skills and routines each entry is: apply is for local modules of your own");
      // PLAN.md is generated from the apply's own plan, so a branch's edit to it would be dropped: say so rather than report success.
      if (changed.includes(`modules/${name}/PLAN.md`)) return refuse("plan_generated", `modules/${name}/PLAN.md is written by apply from the change's own description, so a branch that changes it is refused: restore it to the instance main's version (git checkout origin/main -- modules/${name}/PLAN.md, then commit) and apply again`);
      const had = filesOf(await git.tree(instance, head, `modules/${name}`, 2_000_000), `modules/${name}`);
      if (refused(had)) return had;
      if (!had) return refuse("module_removed", `modules/${name}/ is gone from the branch: a module is removed from the board's Modules page`);
      return await propose.prepare(c.ws, { name, base: tip, files: had, plan: `Applied from \`${branch}\` at ${head} of ${instance}, task ${ref.task}.` }, true);
    } catch (e) {
      return refuse("proposal_unavailable", `the change could not be checked, so nothing was written: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    }
  }

  async function prepare(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown } | Refusal> {
    if (c.tool === "apply") return applyBranch(ref, c);
    // A module proposal is the owner's (its owner tool, no task) or an agent's; an agent's task must be trusted.
    if (c.tool === "propose_module") return (ref && (await agentProposalRefusal(c.ws, ref.task))) ?? propose.prepare(c.ws, c.args);
    if (c.tool === "library_change") return libraryChange(ref, c);
    if (c.tool === "pin_module") return pinModule(ref, c);
    if (c.tool === "publish_app") return publish ? publish.prepare(ref, c.args) : refuse("not_wired", "app code can't be published on this install (no GitHub code host)");
    if (!ref) return refuse("not_allowed", "a push is an agent's, from its own session");
    if (!PUSH_TOOLS.has(c.tool)) return refuse("unknown_tool", `no code tool ${c.tool}`);
    let id: string;
    let upload: { repo: string; branch: string } | undefined;
    if (isBoxPublish(c.tool)) {
      const args = BoxPublishArgs.safeParse(c.args);
      if (!args.success) return refuse("bad_args", "pass { repo, branch, head }");
      if (!ref.box) return refuse("not_in_computer", "code.publish publishes a branch from an agent's own run in its computer");
      id = ref.box.sandbox;
      upload = { repo: args.data.repo, branch: args.data.branch };
    } else {
      const args = PushArgs.safeParse(c.args);
      if (!args.success) return refuse("bad_args", "pass { session }");
      id = args.data.session;
    }
    const s = await standing(c.ws, id, ref, upload);
    if ("kind" in s) return s;
    const { repo, branch, head } = s;
    const wanted = isBoxPublish(c.tool) ? BoxPublishArgs.parse(c.args).head : undefined;
    if (wanted !== undefined && wanted !== head) return refuse("state_mismatch", `${branch} was uploaded again since ${wanted.slice(0, 12)}: publish again`);
    let p: Plan | Refusal;
    try {
      p = await plan(s, ref.agent);
    } catch (e) {
      return refuse("push_unavailable", `the push could not be checked, so nothing was pushed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
    } finally {
      await git.dropRef(repo, id).catch(() => undefined);
    }
    if ("kind" in p) return p;
    const refused = p.parts.find((x) => x.reject);
    if (refused) return refuse(refused.rule, refused.reason);
    const tier1 = p.parts.filter((x) => x.tier === 1);
    const reviewed = tier1.length > 0;
    const plain = c.tool.replace(/_reviewed$/, "");
    if (reviewed && c.tool === plain) return refuse("needs_review", `this push needs review (${tier1.map((x) => x.reason).join("; ")}): call code.${plain}_reviewed`);
    if (!reviewed && c.tool !== plain) return refuse("no_review_needed", `nothing in this push needs review: call code.${plain}`);
    if (reviewed && p.cut) return refuse("too_large_to_review", `this push's diff is over ${DIFF_MAX} characters, more than its review reads whole: push smaller sessions`);
    // The reviewer reads text: a binary file's encoded patch is not content it can judge.
    if (reviewed && /^GIT binary patch$/m.test(p.diff)) return refuse("binary_in_review", "this push needs review and changes a binary file, which the review can't read: push the binary change separately, outside .github/ and the default branch");
    const workflows = p.files.some((f) => WORKFLOWS.test(f));
    return { args: Prepared.parse({ session: id, repo, branch, head, remoteBefore: p.remoteBefore, bases: p.bases, workflows, reviewed, ...(reviewed ? { diff: p.diff } : {}) }) };
  }

  // A proposal's one commit, sent only while the instance's main is at its base, never past the preflight window.
  async function sendProposal(w: Parameters<Executor["execute"]>[0], p: ProposePrepared, task: string | null, pin = false): ReturnType<Executor["execute"]> {
    const notAfter = Date.now() + PREFLIGHT_MS;
    let token: string;
    try {
      const bad = task ? await agentProposalRefusal(w.ws, task) : undefined;
      if (bad) return { outcome: "failed", error: bad.why };
      const r = await propose.ready(w.ws, p, pin);
      if ("kind" in r) return { outcome: "failed", error: r.why };
      // Landed by an earlier try whose answer was lost: only the pin is left to do.
      if (r.already) return { outcome: "delivered", result: await landed(w.ws, p, pin) };
      ({ token } = await d.codeHost.as(p.repo, "write"));
    } catch (e) {
      return { outcome: "failed", error: `nothing was written: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}` };
    }
    const gate = async () => (task ? (await agentProposalRefusal(w.ws, task))?.why : undefined);
    const out = await git.push(p.repo, p.expected, p.branch, token, p.base, notAfter, gate);
    if (out !== "pushed") {
      if ("refused" in out) return { outcome: "failed", error: out.refused };
      if ("rejected" in out) return { outcome: "failed", error: `the instance repository refused the commit, so nothing landed (${out.rejected.slice(0, 200)}): if its main moved, propose again on the new base` };
      if (!(await propose.landed(p).catch(() => false))) return { outcome: "unknown", why: "the commit's answer was lost" };
    }
    return { outcome: "delivered", result: await landed(w.ws, p, pin) };
  }

  // A proposal's landed commit as its result. Its module takes effect once pinned at that commit, the one whose pin change
  // was reviewed (the pin is idempotent, so a try that finds the commit already landed pins too), and only while the module
  // still runs what the review measured from: a pin moved meanwhile is never rolled back. A pin that fails is said, not hidden;
  // whatever main holds beyond the commit is the drift check's (lifecycle/module-compat.ts), never carried in unreviewed.
  async function landed(ws: WorkspaceId, p: ProposePrepared, pin: boolean): Promise<Record<string, string>> {
    // A write stored before its pin change was bound has no measurement to pin by: its commit still lands, and the reviewed
    // `code.pin_module` (or the drift check's task) applies it, so nothing unreviewed runs.
    const unpinned = pin && d.pin
      ? p.from === undefined
        ? "the write was prepared before its pin change was bound: pin it with `code.pin_module` once its commit has landed"
        : await pinAt(ws, p.name, p.expected, p.from)
      : undefined;
    return { repo: p.repo, branch: p.branch, commit: p.expected, ...(unpinned ? { not_applied: `landed in the instance repository, but the module could not be pinned yet: ${unpinned}` } : {}) };
  }

  // Pins `name` at `sha` while it still runs `from` (or `sha` already): the reason when it could not.
  async function pinAt(ws: WorkspaceId, name: string, sha: string, from: string | null): Promise<string | undefined> {
    if (!d.pin) return "this install pins no local modules";
    const unmoved = async () => [from, sha].includes(await runningPin(store, ws, name));
    return d.pin(name, sha, unmoved).catch((e: unknown) => (e instanceof Error ? e.message.slice(0, 300) : "the pin failed"));
  }

  const executor: Executor = {
    async execute(w) {
      if (w.tool === "publish_app") {
        const r = await stored(w.ws, { writeId: w.writeId }).catch(() => undefined);
        const a = r && r.tool === w.tool && !r.task_id ? PublishArgs.safeParse(r.args) : undefined;
        return a?.success && publish ? publish.execute(a.data) : { outcome: "failed", error: "the stored request no longer matches what was authorized" };
      }
      if (w.tool === "pin_module") {
        const r = await stored(w.ws, { writeId: w.writeId }).catch(() => undefined);
        const p = r && r.tool === w.tool && r.task_id ? PinPrepared.safeParse(r.args) : undefined;
        return p?.success && r?.task_id ? sendPin(w.ws, p.data, r.task_id) : { outcome: "failed", error: "the stored request no longer matches what was authorized" };
      }
      if (isProposal(w.tool)) {
        const r = await stored(w.ws, { writeId: w.writeId }).catch(() => undefined);
        const p = r && r.tool === w.tool ? ProposePrepared.safeParse(r.args) : undefined;
        return p?.success && r ? sendProposal(w, p.data, r.task_id, pins(w.tool)) : { outcome: "failed", error: "the stored request no longer matches what was authorized" };
      }
      const notAfter = Date.now() + PREFLIGHT_MS;
      // Until git.push runs nothing can have reached the remote, so any refusal or error before it is a definite failure.
      let ready: { p: z.infer<typeof Prepared>; task: string; token: string; owner: { task: string; agent: string }; rules: Plan["rules"]; upload: { repo: string; branch: string } | undefined };
      try {
        // The stored request, as authorized: its tool and digest, then its own arguments (never the caller's copy).
        const r = await stored(w.ws, { writeId: w.writeId });
        if (!r || r.connection !== w.connection || r.tool !== w.tool || !r.task_id || !r.agent_id) return { outcome: "failed", error: "the stored request no longer matches what was authorized" };
        const p = Prepared.safeParse(r.args);
        if (!p.success) return { outcome: "failed", error: "the write's arguments are not a prepared push" };
        const { session: id, repo, branch, head, remoteBefore } = p.data;
        const owner = { task: r.task_id, agent: r.agent_id };
        const upload = isBoxPublish(r.tool) ? { repo, branch } : undefined;
        let rules: Plan["rules"] | undefined;
        try {
          const s = await standing(w.ws, id, owner, upload);
          if ("kind" in s) return { outcome: "failed", error: s.why };
          if (s.repo !== repo || s.branch !== branch || s.head !== head) return { outcome: "failed", error: "the session no longer matches the reviewed push" };
          // Immediately before sending, the whole decision again: scope, head, tip, ownership facts, bases and tier.
          const again = await plan(s, r.agent_id);
          if ("kind" in again) return { outcome: "failed", error: again.why };
          const refused = again.parts.find((x) => x.reject);
          if (refused) return { outcome: "failed", error: `the push is no longer allowed: ${refused.reason}` };
          if (again.parts.some((x) => x.tier === 1) !== p.data.reviewed) return { outcome: "failed", error: "the push's review tier changed since it was prepared: push again" };
          if (again.remoteBefore !== remoteBefore) return { outcome: "failed", error: `branch moved: ${branch} is at ${again.remoteBefore ?? "nothing"}, not ${remoteBefore ?? "nothing"}: continue the session from the remote head` };
          if (JSON.stringify(again.bases) !== JSON.stringify(p.data.bases)) return { outcome: "failed", error: "what the push changes moved since it was prepared (the default branch moved): push again" };
          rules = again.rules;
        } finally {
          await git.dropRef(repo, id).catch(() => undefined);
        }
        // The App where installed, else the owner's sign-in (legacy's "no App: the owner's sign-in writes everything"); never a box's.
        const { token } = await d.codeHost.as(repo, p.data.workflows ? "workflows" : "write");
        if (Date.now() > notAfter) return { outcome: "failed", error: "the checks before sending took too long, so nothing was pushed: push again" };
        if (!rules) return { outcome: "failed", error: "the push was not checked, so nothing was pushed" };
        ready = { p: p.data, task: owner.task, token, owner, rules, upload };
      } catch (e) {
        return { outcome: "failed", error: `nothing was pushed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}` };
      }
      const { session: id, repo, branch, head, remoteBefore } = ready.p;
      // Lands only while the remote still holds the tip checked above, never starts past the preflight window, and
      // reads the task's provenance and the security rule once more inside the repo's queue, just before git runs.
      const gate = async () => {
        const s = await standing(w.ws, id, ready.owner, ready.upload);
        if ("kind" in s) return s.why;
        // Who owns the branch's open PRs, read again: a PR opened while the push waited is never pushed onto unverified.
        const fresh = await d.facts.facts(repo, branch, TaskId.parse(ready.task));
        const fork = headElsewhere(fresh, repo, branch);
        if (fork) return fork.why;
        const parts = ready.rules(fresh);
        const refused = parts.find((x) => x.reject);
        if (refused) return `the push is no longer allowed: ${refused.reason}`;
        return parts.some((x) => x.tier === 1) !== ready.p.reviewed ? "the push's review tier changed since it was prepared: push again" : undefined;
      };
      const out = await git.push(repo, head, branch, ready.token, remoteBefore, notAfter, gate);
      if (out !== "pushed") {
        if ("refused" in out) return { outcome: "failed", error: out.refused };
        if ("rejected" in out) {
          const signatures = out.signatures ? "; the repository requires signed commits" : "";
          return { outcome: "failed", error: `the push was refused, so nothing landed: ${out.rejected}${signatures}: continue the session from the remote head or push again` };
        }
        const proven = await git.remoteTip(repo, branch).catch(() => undefined);
        if (proven !== head) return { outcome: "unknown", why: "the push's answer was lost" };
      }
      await pushed(w.ws, w.effectKey, ready.task, { repo, branch, head, session: id });
      // A published upload is done with: its staged ref goes (unless the run uploaded the branch again since).
      if (ready.upload) await git.unstage(repo, stagedRef(id, branch), head).catch(() => undefined);
      return { outcome: "delivered", result: { repo, branch, head } };
    },
    // Only the remote branch at the pushed head proves delivery: a tip still where it was cannot show the push never
    // landed (it may have landed and been reset), so anything else is unknown. A proved push gets its event too.
    // A proposal is delivered once its expected commit is in the instance's history.
    async status(w) {
      const row = await stored(w.ws, { effectKey: w.effectKey });
      if (!row) return "unknown";
      if (row.tool === "publish_app") {
        const q = PublishArgs.safeParse(row.args);
        return q.success && publish ? publish.status(q.data) : "unknown";
      }
      if (row.tool === "pin_module") {
        const q = PinPrepared.safeParse(row.args);
        return q.success && (await runningPin(store, w.ws, q.data.name)) === q.data.sha ? { state: "delivered", result: { module: q.data.name, commit: q.data.sha } } : "unknown";
      }
      if (isProposal(row.tool)) {
        const q = ProposePrepared.safeParse(row.args);
        return q.success && (await propose.landed(q.data).catch(() => false)) ? { state: "delivered", result: await landed(w.ws, q.data, pins(row.tool)) } : "unknown";
      }
      const p = Prepared.safeParse(row.args);
      if (!p.success || !row.task_id) return "unknown";
      const tip = await git.remoteTip(p.data.repo, p.data.branch).catch(() => undefined);
      if (tip !== p.data.head) return "unknown";
      await pushed(w.ws, w.effectKey, row.task_id, { repo: p.data.repo, branch: p.data.branch, head: p.data.head, session: p.data.session });
      return { state: "delivered", result: { repo: p.data.repo, branch: p.data.branch, head: p.data.head } };
    },
  };
  return { prepare, executor };
}
