import { z } from "zod";
import { SessionRow } from "../../launcher/protocol.ts";
import { append } from "../events/index.ts";
import { errText, log, OWNER_REPOS_SETTING, ownerListed, refuse, SandboxId, TaskId, WorkspaceId, type AttemptRef, type Refusal } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import { writeDigest } from "@aidenhq/core-sdk";
import type { Executor, ToolCall } from "../writes/index.ts";
import { repoParts, scopeRefusal, type CodeHost, type OpenPull } from "./codehost.ts";
import { PREFLIGHT_MS, stagedRef, type GitCache } from "./git.ts";
import { pinAt, pinHandler, type Pinner } from "./pin.ts";
import { proposalHandlers } from "./propose.ts";
import { publishApp, publishAppHandler, type OwnerTickets, type PublishDeps } from "./publish-app.ts";
import { publishParts, type Branch, type Part, type Ship } from "./publish.ts";
import { pushReason, pushRule, type PushRule } from "./push-refusal.ts";
import { publishScopeRefusal, type PushScope } from "./scope.ts";
import { CODE } from "./session.ts";
import type { NewAgents } from "./simple-agent.ts";

// `code.publish`: a branch an agent's own run (ADR 0024) uploaded from its computer (`aidenhq publish`, the box route's
// `publish`) onto the repository, through the write record [R:core.box-no-credentials]. The box never held a credential:
// the kernel checks the staged head and pushes it itself as a fast-forward of the tip it checked. `prepare` binds exactly
// what is pushed into the write's digest; `execute` re-reads every fact right before sending and lands only on the tip it
// checked; `status` proves delivery only by the remote branch standing at the head.

// What a branch's open PRs say about who owns it: 3b's code host and Ship bind this from their records.
export type PublishFacts = { facts(repo: string, branch: string, task: TaskId): Promise<{ handoff?: boolean; adopted?: boolean; ship?: Ship }> };
// `pin`: puts the instance's local module at a landed commit (pin.ts). `newAgents`: what `code.agent_new` reads of the install.
// `app`: what an app's code from the owner's Claude (`code.publish_app`) needs besides the code host: the pull request side and the app starter.
export type PushDeps = { store: Store; git: GitCache; codeHost: CodeHost; facts: PublishFacts; scope: PushScope; pin?: Pinner; newAgents?: NewAgents; app?: Pick<PublishDeps, "pulls" | "starter" | "published"> & { tickets: OwnerTickets } };

// `head`: the commit the caller uploaded; a later upload of the branch in between refuses the call rather than push that one.
const BoxPublishArgs = z.object({ repo: z.string().min(1).max(200), branch: z.string().min(1).max(200), head: z.string().regex(/^[0-9a-f]{40}$/) }).strict();
// A reviewed push carries the diff it publishes, so the reviewer reads the code itself; `cut` marks one past DIFF_MAX.
// `bases`: what the change was measured against (the default branch's merge base, null for the empty tree, and the
// branch's tip), bound so a moved base re-decides rather than sends what nobody reviewed.
// `owner`: the repo is one the owner listed (`OWNER_REPOS_SETTING`), so the push is one commit GitHub makes as his sign-in.
const Prepared = z.object({ session: SandboxId, repo: z.string(), branch: z.string(), head: z.string(), remoteBefore: z.string().nullable(), bases: z.array(z.string().nullable()), workflows: z.boolean(), reviewed: z.boolean(), diff: z.string().optional(), owner: z.literal(true).optional(), outside: z.literal(true).optional() }).strict();
// Whether a push's rules still call for the review it was prepared with: a tier-1 part, or a push someone else's message caused.
const needsReview = (parts: { tier: number }[], p: { outside?: true | undefined }) => parts.some((x) => x.tier === 1) || p.outside === true;
const WriteRow = z.object({ task_id: z.string().nullable(), agent_id: z.string().nullable(), connection: z.string(), tool: z.string(), account: z.string().nullable(), args: z.unknown(), rendered: z.unknown().nullable(), digest: z.string() });
const Row = z.object({ task_id: z.string().nullable(), agent_id: z.string().nullable(), untrusted: z.boolean(), spec: z.unknown(), number: z.coerce.number() });
const WORKFLOWS = /(^|\/)\.github\/workflows\//;
// The most diff a reviewed push carries; a larger one is refused rather than reviewed in part.
const DIFF_MAX = 150_000;
// The most one file may be in a commit made through GitHub's API (its request carries every file whole).
const OWNER_FILE_MAX = 10_000_000;
const OWNER_SETTING = `GitHub's "Repos where agent work goes out as you" (${OWNER_REPOS_SETTING}) at #/agents/modules/github`;
// The modes GitHub's API commit can write: regular files, an executable one only as it already was.
const PLAIN = new Set(["100644", "100755", "000000"]);

function pushRefusalError(rejected: string, rule: PushRule, ownerListed: boolean): string {
  const escape = ownerListed ? "" : `, or list the repository in ${OWNER_SETTING} so the push goes out as the owner's GitHub sign-in`;
  return rule === "signed_commits"
    ? `the push was refused, so nothing landed: ${rejected}. The repository requires signed commits, so an unsigned agent push to this branch cannot land: a person must push a signed commit${escape}`
    : `the push was refused, so nothing landed: ${rejected}. The repository's rules refuse this push, so an agent push to this branch cannot land: a person must resolve the rule${escape}`;
}

/** A commit message as the owner sends it: no AI attribution (co-author trailers, generated-by or AidenHQ lines). */
function ownerMessage(message: string): string {
  const kept = message.split("\n").filter((l) => !/^\s*co-authored-by:/i.test(l) && !/aidenhq\.ai/i.test(l) && !/^\s*(?:🤖\s*)?generated (?:with|by)\b/i.test(l));
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

type Stored = z.infer<typeof WriteRow>;
type Write = Parameters<Executor["execute"]>[0];
type Prepare = (ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }) => Promise<{ args: unknown } | Refusal>;
type Status = Awaited<ReturnType<NonNullable<Executor["status"]>>>;
// One code tool's handler, over its stored arguments `A` once the write is checked. `task`: true, the write is an agent's from
// its task; false, it has no task; unset, either.
type Family<A> = {
  args: z.ZodType<A>;
  task?: boolean;
  prepare: Prepare;
  // `notAfter`: the preflight deadline, taken before the stored write was read.
  send(w: Write, a: A, row: Stored, notAfter: number): ReturnType<Executor["execute"]>;
  status(w: { ws: WorkspaceId; effectKey: string }, a: A, row: Stored): Promise<Status>;
};
type Handler = { prepare: Prepare; send(w: Write, row: Stored, notAfter: number): ReturnType<Executor["execute"]>; status(w: { ws: WorkspaceId; effectKey: string }, row: Stored): Promise<Status> };
type CodeTool = "publish" | "publish_reviewed" | "propose_module" | "library_change" | "agent_new" | "apply" | "pin_module" | "publish_app";
const MISMATCH = { outcome: "failed" as const, error: "the stored request no longer matches what was authorized" };

// A family as the dispatcher calls it: the stored arguments decoded by the family's own schema, and the row's task as the
// family requires; anything else is a mismatch, never sent, and proves nothing.
function handler<A>(f: Family<A>): Handler {
  const decoded = (row: Stored) => {
    const a = f.args.safeParse(row.args);
    const owned = f.task === undefined || (f.task ? Boolean(row.task_id && row.agent_id) : !row.task_id);
    return a.success && owned ? a : undefined;
  };
  return {
    prepare: f.prepare,
    async send(w, row, notAfter) {
      const a = decoded(row);
      return a ? f.send(w, a.data, row, notAfter) : MISMATCH;
    },
    async status(w, row) {
      const a = decoded(row);
      return a ? f.status(w, a.data, row) : "unknown";
    },
  };
}

// Phase 6's default: an open PR on the branch has an owner nobody can verify until 3b binds the port, so any push onto it
// is refused without Ship.
export function openPrFacts(codeHost: CodeHost): PublishFacts {
  return { facts: async (repo, branch) => unverifiedFacts(await codeHost.openPulls(repo, branch), branch) };
}
/** What the open PRs on a branch say with nobody vouching for them: the first one refuses any push onto it. */
export function unverifiedFacts(open: OpenPull[], branch: string): Awaited<ReturnType<PublishFacts["facts"]>> {
  const n = open[0]?.number;
  return n === undefined ? {} : { ship: { number: n, generation: 0, expected: "", branch } };
}

// A push lands on the uploaded repo and branch; one onto a PR whose head lives elsewhere is 3b's.
function headElsewhere(facts: Awaited<ReturnType<PublishFacts["facts"]>>, repo: string, branch: string): Refusal | undefined {
  const s = facts.ship;
  if (!s || !((s.headRepo && s.headRepo.toLowerCase() !== repo.toLowerCase()) || (s.headRef !== undefined && s.headRef !== branch))) return undefined;
  return refuse("ship_fork", `that PR's head is ${s.headRepo ?? repo} \`${s.headRef ?? branch}\`, not this branch: nothing was pushed`);
}

export function codePush(d: PushDeps): { prepare(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown } | Refusal>; executor: Executor } {
  const { store, git } = d;

  // What a push publishes: its repo and branch, the head, its task, and the check that the head is still the one staged (`load`).
  type Source = { repo: string; branch: string; head: string; number: number; task: TaskId; load(): Promise<Refusal | undefined> };

  // The agent run as the attempt may push from it: its own and trusted.
  async function run(tx: Tx, ws: WorkspaceId, id: string, ref: { task: string; agent: string }): Promise<z.infer<typeof Row> | Refusal> {
    const { rows } = await tx.query(
      `select s.task_id, s.agent_id, s.spec, t.number,
              (s.untrusted or exists (select 1 from core.code_untrusted u where u.workspace_id = s.workspace_id and u.task_id = s.task_id)) as untrusted
       from core.sandboxes s join core.tasks t on t.workspace_id = s.workspace_id and t.id = s.task_id
       where s.workspace_id = $1 and s.id = $2 and s.kind = 'session'`,
      [ws, id],
    );
    const row = rows[0] ? Row.parse(rows[0]) : undefined;
    if (!row || row.task_id !== ref.task || row.agent_id !== ref.agent) return refuse("not_your_session", "code.publish publishes a branch from this task's own run");
    if (row.untrusted) return refuse("untrusted_session", "untrusted run: its code ran from outside the repository and is never pushed");
    return row;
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

  // Everything the push decision reads, fresh: the repo still in scope, the staged head, the branch's tip, and the
  // publish rules over what the push changes: the branch's whole change against the default branch's merge base when new,
  // else the change it adds against the branch's tip.
  // `rules`: the same rules over fresh ownership facts, for the last look inside the push queue.
  // `owner`: the repo is listed to take agent work as the owner's sign-in; `from`: the commit its API commit lands on (the tip, else the merge base).
  type Plan = { remoteBefore: string | null; bases: (string | null)[]; files: string[]; diff: string; cut: boolean; parts: Part[]; owner: boolean; from: string | null; rules(facts: Awaited<ReturnType<PublishFacts["facts"]>>): Part[] };
  async function plan(s: Source, agent: string): Promise<Plan | Refusal> {
    const { repo, branch, head } = s;
    const out = await scopeRefusal(repo, { codeHost: d.codeHost, listed: d.scope.listed }, { write: true });
    if (out) return refuse(out.code === "out_of_scope" ? "repo_out_of_scope" : out.code, out.why);
    const bad = await s.load();
    if (bad) return bad;
    const remoteBefore = (await git.resolve(repo, `refs/heads/${branch}`)) ?? null;
    const owner = ownerListed(d.scope.ownerRepos?.() ?? [], repo);
    // On a repo the owner listed, the branch's tip is GitHub's own remake of the last head published (same tree, another commit).
    const contained = async (tip: string) => (await git.descends(repo, tip, head)) || (owner && (await git.holdsTree(repo, head, tip)));
    if (remoteBefore && !(await contained(remoteBefore))) return refuse("branch_moved", `${branch} moved to ${remoteBefore.slice(0, 12)}, which the uploaded head does not contain: merge the remote branch in and publish again`);
    const facts = await d.facts.facts(repo, branch, s.task);
    const fork = headElsewhere(facts, repo, branch);
    if (fork) return fork;
    const defaultBranch = await d.codeHost.defaultBranch(repo);
    const mb = await git.mergeBase(repo, head, defaultBranch);
    const defaultTip = await git.resolve(repo, `refs/heads/${defaultBranch}`);
    // A new branch counts its whole change against the default branch's merge base; a push onto an existing branch counts
    // only what it adds against the branch's remote tip, not the branch's pre-existing commits.
    let changes: { files: string[]; diff: string; cut: boolean };
    if (!remoteBefore) {
      changes = await git.publishes(repo, head, [mb], DIFF_MAX);
    } else {
      const baseBefore = await git.mergeBase(repo, remoteBefore, defaultBranch);
      // Paths the branch itself changed before this push: one the head puts back as the default has it is still reviewed.
      const earlier = new Set((await git.publishes(repo, remoteBefore, [baseBefore], 0)).files);
      const delta = await git.publishes(repo, head, [remoteBefore], 0);
      // A path this push touches counts unless merging the default branch brought it in unchanged: it changed between the
      // merge base before and the one now, the branch had not changed it before, and head takes the merged default's
      // version (that merge base, not a later default tip — so a push's own matching change stays reviewed) as it is.
      let kept = delta.files;
      if (mb && baseBefore && mb !== baseBefore && (await git.descends(repo, baseBefore, mb))) {
        const [upstream, resolved] = await Promise.all([git.publishes(repo, mb, [baseBefore], 0), git.publishes(repo, head, [mb], 0)]);
        const merged = new Set(upstream.files);
        const own = new Set(resolved.files);
        kept = delta.files.filter((f) => !merged.has(f) || earlier.has(f) || own.has(f));
      }
      // The paths always count for the publish rules; only the patch text is capped, and pathspecs are chunked so a large
      // push stays under the command-line size limit.
      let diff = "";
      let cut = false;
      for (let i = 0; i < kept.length && !cut; i += 100) {
        const d = await git.publishes(repo, head, [remoteBefore], DIFF_MAX - diff.length, kept.slice(i, i + 100));
        diff += d.diff;
        cut = d.cut;
      }
      changes = { files: kept, diff, cut };
    }
    const bases = [mb, ...(remoteBefore && remoteBefore !== mb ? [remoteBefore] : [])];
    const instanceRepo = d.scope.instanceRepo(), productRepo = d.scope.productRepo();
    const state = {
      agentsOrgs: d.scope.agentsOrgs(),
      ...(instanceRepo ? { instanceRepo } : {}),
      ...(productRepo ? { productRepo } : {}),
      requester: { platform: d.scope.platform(agent) },
      namespace: String(s.number),
    };
    const rules = (f: typeof facts): Part[] => publishParts({ repo, branch, files: changes.files, defaultBranch, empty: defaultTip === undefined, ...f }, state);
    return { remoteBefore, bases, ...changes, parts: rules(facts), rules, owner, from: remoteBefore ?? mb };
  }

  // A push as the owner's sign-in: his GitHub sign-in connected, and only changes GitHub's API commit writes as git has them.
  async function ownerRefusal(repo: string, from: string | null, head: string): Promise<Refusal | undefined> {
    const signedIn = await d.codeHost.as(repo, "read", { owner: true }).then((t) => t.as === "owner", () => false);
    if (!signedIn) return refuse("owner_signin_needed", `${repo} is listed in ${OWNER_SETTING}, so it is published as the owner's own GitHub sign-in, and GitHub is not signed in: the owner connects GitHub, or takes the repo off that list. Nothing was published`);
    if (!from) return refuse("no_shared_history", `${repo}'s branch shares no history with its default branch, which a commit made as the owner's sign-in needs: nothing was published`);
    const odd = (await git.changes(repo, from, head)).find((c) => !PLAIN.has(c.before) || !PLAIN.has(c.after) || (c.before === "000000" ? c.after === "100755" : c.after !== "000000" && c.after !== c.before));
    if (odd) return refuse("owner_commit_unsupported", `${odd.path} is a new executable, a link, a submodule or a mode change, which a commit made as the owner's sign-in on ${repo} can't carry (GitHub writes regular files): leave that change to a person and publish the rest. Nothing was published`);
    return undefined;
  }

  // The upload as it may be pushed now, and the security rule over its task: read again at the send boundary.
  const standing = async (ws: WorkspaceId, id: string, owner: { task: string; agent: string }, upload: { repo: string; branch: string }) => {
    const got = await uploaded(ws, id, owner, upload.repo, upload.branch);
    if ("kind" in got) return got;
    return (await securityRefusal(ws, got.task, got.repo)) ?? got;
  };

  const pushed = (ws: WorkspaceId, effectKey: string, task: string, body: object) =>
    store.tx((tx) => append(tx, ws, { source: "core", sourceId: `code.pushed:${effectKey}`, kind: "code.pushed", actor: { kind: "system" }, taskId: TaskId.parse(task), body }));

  // A publish the remote refused on a repository rule (signed commits, a protected branch): the kernel's receipt for the
  // module that filed the task, so Ship holds the PR for a person instead of asking the Engineer again. The append is keyed
  // by the write, so a failed attempt is tried once more; a receipt still lost leaves the refusal's own answer intact, and
  // Ship falls back to the fix retry.
  const refusedPublish = async (ws: WorkspaceId, effectKey: string, task: string, body: { repo: string; branch: string; before: string | null; head: string; code: string; reason: string }) => {
    for (const attempt of [1, 2]) {
      try {
        await store.tx((tx) => append(tx, ws, { source: "core", sourceId: `code.publish_refused:${effectKey}`, kind: "code.publish_refused", actor: { kind: "system" }, taskId: TaskId.parse(task), body }));
        return;
      } catch (err) {
        if (attempt === 2) log("error", "sandbox", "recording a refused publish failed", err);
      }
    }
  };

  const securityRefusal = async (ws: WorkspaceId, task: TaskId, repo: string) => {
    const listed = await d.scope.securityPrs(repo);
    return store.tx((tx) => publishScopeRefusal(tx, ws, task, repo, d.scope, listed));
  };

  // The stored request as authorized, by its id or its effect key: undefined when it is gone or no longer hashes to its
  // digest (a changed row is never sent and proves nothing).
  async function stored(ws: WorkspaceId, by: { writeId: string } | { effectKey: string }): Promise<Stored | undefined> {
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
  async function proposalRefusal(ws: WorkspaceId, task: string): Promise<Refusal | undefined> {
    const untrusted = await untrustedTask(ws, task);
    if (untrusted) return untrusted;
    const repo = d.scope.instanceRepo();
    return repo ? securityRefusal(ws, TaskId.parse(task), repo) : undefined;
  }


  // A branch the run uploaded, checked against every publish rule; `code.publish_reviewed` when its push needs the AI reviewer.
  const preparePublish: Prepare = async (ref, c) => {
    if (!ref) return refuse("not_allowed", "a push is an agent's, from its own run");
    const args = BoxPublishArgs.safeParse(c.args);
    if (!args.success) return refuse("bad_args", "pass { repo, branch, head }");
    if (!ref.box) return refuse("not_in_computer", "code.publish publishes a branch from an agent's own run in its computer");
    const id = ref.box.sandbox;
    const s = await standing(c.ws, id, ref, { repo: args.data.repo, branch: args.data.branch });
    if ("kind" in s) return s;
    const { repo, branch, head } = s;
    if (args.data.head !== head) return refuse("state_mismatch", `${branch} was uploaded again since ${args.data.head.slice(0, 12)}: publish again`);
    let p: Plan | Refusal;
    try {
      p = await plan(s, ref.agent);
    } catch (e) {
      return refuse("push_unavailable", `the push could not be checked, so nothing was pushed: ${errText(e).slice(0, 300)}`);
    }
    if ("kind" in p) return p;
    const refused = p.parts.find((x) => x.reject);
    if (refused) return refuse(refused.rule, refused.reason);
    // A push someone other than the owner caused (its run's request policy) is read by the reviewer on its diff, like any tier-1 push.
    const outside = (await store.pool.query("select 1 from core.attempts where workspace_id = $1 and id = $2 and policy_id is not null", [c.ws, ref.attempt])).rowCount === 1;
    const tier1 = [...p.parts.filter((x) => x.tier === 1), ...(outside ? [{ reason: "someone other than the owner caused this work, so the reviewer reads what it publishes" }] : [])];
    const reviewed = tier1.length > 0;
    const plain = c.tool.replace(/_reviewed$/, "");
    if (reviewed && c.tool === plain) return refuse("needs_review", `this push needs review (${tier1.map((x) => x.reason).join("; ")}): call code.${plain}_reviewed`);
    if (!reviewed && c.tool !== plain) return refuse("no_review_needed", `nothing in this push needs review: call code.${plain}`);
    if (reviewed && p.cut) return refuse("too_large_to_review", `this push's diff is over ${DIFF_MAX} characters, more than its review reads whole: publish it in smaller parts`);
    // The reviewer reads text: a binary file's encoded patch is not content it can judge.
    if (reviewed && /^GIT binary patch$/m.test(p.diff)) return refuse("binary_in_review", "this push needs review and changes a binary file, which the review can't read: push the binary change separately, outside .github/ and the default branch");
    if (p.owner) {
      const no = await ownerRefusal(repo, p.from, head).catch((e: unknown) => refuse("push_unavailable", `the push could not be checked, so nothing was pushed: ${errText(e).slice(0, 300)}`));
      if (no) return no;
    }
    const workflows = p.files.some((f) => WORKFLOWS.test(f));
    return { args: Prepared.parse({ session: id, repo, branch, head, remoteBefore: p.remoteBefore, bases: p.bases, workflows, reviewed, ...(reviewed ? { diff: p.diff } : {}), ...(p.owner ? { owner: true } : {}), ...(outside ? { outside: true } : {}) }) };
  };

  // Only the remote branch at the pushed head proves delivery: a tip still where it was cannot show the push never
  // landed (it may have landed and been reset), so anything else is unknown. A proved push gets its event too.
  const publishFamily: Family<z.infer<typeof Prepared>> = {
    args: Prepared,
    task: true,
    prepare: preparePublish,
    // The stored request's own arguments (never the caller's copy), every fact re-read right before sending.
    async send(w, prepared, row, notAfter) {
      const task = row.task_id, agent = row.agent_id;
      if (!task || !agent) return MISMATCH;
      // Until git.push runs nothing can have reached the remote, so any refusal or error before it is a definite failure.
      let ready: { p: z.infer<typeof Prepared>; task: string; token: string; owner: { task: string; agent: string }; rules: Plan["rules"]; from: string | null };
      try {
        const { session: id, repo, branch, head, remoteBefore } = prepared;
        const owner = { task, agent };
        const s = await standing(w.ws, id, owner, { repo, branch });
        if ("kind" in s) return { outcome: "failed", error: s.why };
        if (s.repo !== repo || s.branch !== branch || s.head !== head) return { outcome: "failed", error: "the upload no longer matches the reviewed push" };
        // Immediately before sending, the whole decision again: scope, head, tip, ownership facts, bases and tier.
        const again = await plan(s, agent);
        if ("kind" in again) return { outcome: "failed", error: again.why };
        const refused = again.parts.find((x) => x.reject);
        if (refused) return { outcome: "failed", error: `the push is no longer allowed: ${refused.reason}` };
        if (needsReview(again.parts, prepared) !== prepared.reviewed) return { outcome: "failed", error: "the push's review tier changed since it was prepared: push again" };
        if (again.remoteBefore !== remoteBefore) return { outcome: "failed", error: `branch moved: ${branch} is at ${again.remoteBefore ?? "nothing"}, not ${remoteBefore ?? "nothing"}: merge the remote branch in and publish again` };
        if (JSON.stringify(again.bases) !== JSON.stringify(prepared.bases)) return { outcome: "failed", error: "what the push changes moved since it was prepared (the default branch moved): push again" };
        if (prepared.reviewed && (again.cut || again.diff !== prepared.diff)) return { outcome: "failed", error: "the push's reviewed diff changed since it was prepared (the default branch moved): push again" };
        if (again.owner !== Boolean(prepared.owner)) return { outcome: "failed", error: `whether ${repo} is published as the owner's sign-in (${OWNER_REPOS_SETTING}) changed since this push was prepared: publish again` };
        let token = "";
        if (again.owner) {
          const no = await ownerRefusal(repo, again.from, head);
          if (no) return { outcome: "failed", error: no.why };
        } else {
          // The App where installed, else the owner's sign-in; never a box's.
          ({ token } = await d.codeHost.as(repo, prepared.workflows ? "workflows" : "write"));
        }
        if (Date.now() > notAfter) return { outcome: "failed", error: "the checks before sending took too long, so nothing was pushed: push again" };
        ready = { p: prepared, task, token, owner, rules: again.rules, from: again.from };
      } catch (e) {
        return { outcome: "failed", error: `nothing was pushed: ${errText(e).slice(0, 300)}` };
      }
      const { session: id, repo, branch, head, remoteBefore } = ready.p;
      // Lands only while the remote still holds the tip checked above, never starts past the preflight window, and
      // reads the task's provenance and the security rule once more inside the repo's queue, just before git runs.
      const gate = async () => {
        const s = await standing(w.ws, id, ready.owner, { repo, branch });
        if ("kind" in s) return s.why;
        // Who owns the branch's open PRs, read again: a PR opened while the push waited is never pushed onto unverified.
        const fresh = await d.facts.facts(repo, branch, TaskId.parse(ready.task));
        const fork = headElsewhere(fresh, repo, branch);
        if (fork) return fork.why;
        const parts = ready.rules(fresh);
        const refused = parts.find((x) => x.reject);
        if (refused) return `the push is no longer allowed: ${refused.reason}`;
        return needsReview(parts, ready.p) !== ready.p.reviewed ? "the push's review tier changed since it was prepared: push again" : undefined;
      };
      if (ready.p.owner && ready.from) return ownerSend(w, ready.p, ready.task, ready.from, notAfter, gate);
      const out = await git.push(repo, head, branch, ready.token, remoteBefore, notAfter, gate);
      if (out !== "pushed") {
        if ("refused" in out) return { outcome: "failed", error: out.refused };
        if ("rejected" in out) {
          if (out.rule) {
            const code = out.signatures ? "signed_commits" : "repository_rule";
            await refusedPublish(w.ws, w.effectKey, ready.task, { repo, branch, before: remoteBefore, head, code, reason: out.rejected });
            return { outcome: "failed", error: pushRefusalError(out.rejected, code, false) };
          }
          return { outcome: "failed", error: `the push was refused, so nothing landed: ${out.rejected}: merge the remote branch in or publish again` };
        }
        const proven = await git.remoteTip(repo, branch).catch(() => undefined);
        if (proven !== head) return { outcome: "unknown", why: "the push's answer was lost" };
      }
      await pushed(w.ws, w.effectKey, ready.task, { repo, branch, head, session: id });
      // A published upload is done with: its staged ref goes (unless the run uploaded the branch again since).
      await git.unstage(repo, stagedRef(id, branch), head).catch(() => undefined);
      return { outcome: "delivered", result: { repo, branch, head } };
    },
    async status(w, p, row) {
      if (!row.task_id) return "unknown";
      if (p.owner) {
        const made = await remade(p);
        if (!made) return "unknown";
        await pushed(w.ws, w.effectKey, row.task_id, { repo: p.repo, branch: p.branch, head: made, session: p.session });
        return { state: "delivered", result: { repo: p.repo, branch: p.branch, head: made } };
      }
      const tip = await git.remoteTip(p.repo, p.branch).catch(() => undefined);
      if (tip !== p.head) return "unknown";
      await pushed(w.ws, w.effectKey, row.task_id, { repo: p.repo, branch: p.branch, head: p.head, session: p.session });
      return { state: "delivered", result: { repo: p.repo, branch: p.branch, head: p.head } };
    },
  };

  // The branch's tip when it is GitHub's commit of exactly the uploaded head's content on the commit the push landed on (the tip
  // checked, else the merge base): one commit on that parent holding that tree.
  async function remade(p: z.infer<typeof Prepared>): Promise<string | undefined> {
    const tip = await git.remoteTip(p.repo, p.branch).catch(() => undefined);
    const on = p.remoteBefore ?? p.bases[0];
    if (!tip || !on || tip === p.remoteBefore) return undefined;
    await git.fetch(p.repo, tip).catch(() => undefined);
    const [tree, parent] = await Promise.all([git.treeOf(p.repo, tip), git.resolve(p.repo, `${tip}^`)]);
    return tree && parent === on && tree === (await git.treeOf(p.repo, p.head)) ? tip : undefined;
  }

  // A repo the owner listed: the uploaded content as one commit GitHub makes and signs as his sign-in, on the tip checked (or on
  // the merge base, as a new branch), its message without AI attribution. The upload stays staged: the next upload builds on it.
  async function ownerSend(w: Write, p: z.infer<typeof Prepared>, task: string, from: string, notAfter: number, gate: () => Promise<string | undefined>): ReturnType<Executor["execute"]> {
    const { repo, branch, head, session } = p;
    let made: Awaited<ReturnType<NonNullable<CodeHost["ownerCommit"]>>>;
    try {
      const why = await gate();
      if (why) return { outcome: "failed", error: why };
      if (Date.now() > notAfter) return { outcome: "failed", error: "the checks before sending took too long, so nothing was pushed: push again" };
      const changes = await git.changes(repo, from, head);
      // No prototype: a file named `__proto__` is a path like any other.
      const files: Record<string, Buffer> = Object.create(null);
      for (const c of changes) {
        if (c.after === "000000") continue;
        const bytes = await git.blob(repo, head, c.path, OWNER_FILE_MAX);
        if (bytes === "absent") throw new Error(`${c.path} is missing at ${head.slice(0, 12)}`);
        files[c.path] = bytes;
      }
      const deletions = changes.filter((c) => c.after === "000000").map((c) => c.path);
      const message = ownerMessage((await git.message(repo, head)) ?? "") || `Update ${branch}`;
      if (!d.codeHost.ownerCommit) return { outcome: "failed", error: `${repo}'s code host can't make a commit as the owner: nothing was pushed` };
      made = await d.codeHost.ownerCommit(repo, { branch, expected: from, create: p.remoteBefore === null, message, files, deletions });
    } catch (e) {
      return { outcome: "failed", error: `nothing was pushed: ${errText(e).slice(0, 300)}` };
    }
    if ("refused" in made) {
      const code = pushRule(made.refused);
      const reason = pushReason(made.refused);
      const rule = code ?? pushRule(reason);
      if (rule) {
        await refusedPublish(w.ws, w.effectKey, task, { repo, branch, before: p.remoteBefore, head, code: rule, reason });
        return { outcome: "failed", error: pushRefusalError(reason, rule, true) };
      }
      return { outcome: "failed", error: `the push was refused, so nothing landed: ${reason}` };
    }
    const sha = "sha" in made ? made.sha : await remade(p);
    if (!sha) return { outcome: "unknown", why: `GitHub's answer to the commit was lost (${"unanswered" in made ? made.unanswered : ""})` };
    await git.fetch(repo, sha).catch(() => undefined);
    await pushed(w.ws, w.effectKey, task, { repo, branch, head: sha, session });
    return { outcome: "delivered", result: { repo, branch, head: sha } };
  }

  const pin = d.pin;
  const proposals = proposalHandlers({ store, git, codeHost: d.codeHost, instanceRepo: d.scope.instanceRepo, proposalRefusal, ...(d.newAgents ? { newAgents: d.newAgents } : {}), ...(pin ? { pinAt: (ws: WorkspaceId, p: { name: string; sha: string; from: string | null }) => pinAt({ store, pin }, ws, p) } : {}) });
  const publish = d.app ? publishApp({ git, codeHost: d.codeHost, ...d.app, agentsOrgs: d.scope.agentsOrgs, productRepo: d.scope.productRepo, instanceRepo: d.scope.instanceRepo }) : undefined;
  const HANDLERS: Record<CodeTool, Handler> = {
    publish: handler(publishFamily),
    publish_reviewed: handler(publishFamily),
    propose_module: handler(proposals.propose_module),
    library_change: handler(proposals.library_change),
    agent_new: handler(proposals.agent_new),
    apply: handler(proposals.apply),
    pin_module: handler(pinHandler({ store, git, codeHost: d.codeHost, instanceRepo: d.scope.instanceRepo, proposalRefusal, ...(pin ? { pin } : {}) })),
    publish_app: handler(publishAppHandler(publish)),
  };
  const isCodeTool = (tool: string): tool is CodeTool => Object.hasOwn(HANDLERS, tool);

  const prepare: Prepare = (ref, c) => (isCodeTool(c.tool) ? HANDLERS[c.tool].prepare(ref, c) : Promise.resolve(refuse("unknown_tool", `no code tool ${c.tool}`)));
  const executor: Executor = {
    // The stored request, as authorized: its digest, connection and tool, then its handler over its own arguments.
    async execute(w) {
      const notAfter = Date.now() + PREFLIGHT_MS;
      const r = await stored(w.ws, { writeId: w.writeId }).catch(() => undefined);
      return r && r.connection === w.connection && r.tool === w.tool && isCodeTool(r.tool) ? HANDLERS[r.tool].send(w, r, notAfter) : MISMATCH;
    },
    async status(w) {
      const row = await stored(w.ws, { effectKey: w.effectKey });
      return row && isCodeTool(row.tool) ? HANDLERS[row.tool].status(w, row) : "unknown";
    },
  };
  return { prepare, executor };
}
