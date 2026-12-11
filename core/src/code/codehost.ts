import { z } from "zod";
import { refuse, TaskId, type WorkspaceId } from "../kinds/index.ts";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";
import { KeptEntry, markUntrusted, publishScopeRefusal, unverifiedFacts, type CodeHost, type GitCache, type PublishFacts, type PushScope, type ReviewTarget } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";

// The kernel's side of the code host module: who owns a branch's open PRs (`publish_facts`, answered by the module that
// declares it), and the two host functions its writes need. The module is named nowhere here: whichever loaded module
// declares `provides: [publish_facts]` answers.

const FACTS_MS = 20_000;
// Ship's view of an adopted PR (phase 6's `Ship`), as a module that tracks adoptions answers it.
const ShipFacts = z.strictObject({
  number: z.number().int(),
  generation: z.number().int(),
  expected: z.string(),
  head: z.string().exactOptional(),
  headRepo: z.string().nullable().exactOptional(),
  headRef: z.string().exactOptional(),
  canModify: z.boolean().exactOptional(),
  branch: z.string().exactOptional(),
  bound: z.string().exactOptional(),
  baseRef: z.string().exactOptional(),
  current: z.number().int().nullable().exactOptional(),
  task: z.string().exactOptional(),
  hold: z.strictObject({ kind: z.string(), reason: z.string().exactOptional() }).exactOptional(),
  filedOn: z.array(z.string()).exactOptional(),
});
const FiledAsk = z.strictObject({ repo: z.string().min(3).max(201), number: z.number().int(), branch: z.string().min(1).max(255) });
const FactsAnswer = z.strictObject({ adopted: z.boolean().optional(), handoff: z.boolean().optional(), ship: ShipFacts.optional() });

/** A task's markers the push gate asks Ship about: only fix and Dependabot markers of a task Ship's own subscriber filed. */
export function shipMarkersFor(store: Store, ws: WorkspaceId): (task: TaskId) => Promise<string[]> {
  return async (task) => {
    const { rows } = await store.pool.query(
      `select m.marker from core.task_markers m
       join core.tasks t on t.workspace_id = m.workspace_id and t.id = m.task_id
       where m.workspace_id = $1 and m.task_id = $2 and t.filed_by = 'ship'
         and (m.marker like 'ship:fix:%' or m.marker like 'ship:dependabot:%')
       order by m.marker`,
      [ws, task],
    );
    return rows.map((r) => String(r.marker));
  };
}

/**
 * Phase 6's `PublishFacts` bound to the op `codehost:facts` of every loaded module that declares `provides:
 * [publish_facts]` (the code host's own PRs, Ship's adoptions). An adoption a module reports wins (its generation and
 * head are checked); then a branch whose open PRs (as the kernel read them) a module says are all this task's is adopted
 * or handed off; anything else falls to phase 6's floor, which refuses a push onto any open PR nobody can verify. A module that errors,
 * times out or answers out of shape throws: the push is refused, never read as "no open PR".
 */
export function moduleFacts(host: ModuleHost, codeHost: CodeHost, markers: (task: TaskId) => Promise<string[]>): PublishFacts {
  return {
    async facts(repo, branch, task) {
      // The open PRs on the branch, read by the kernel: a module vouches for every one of them or for none.
      const open = await codeHost.openPulls(repo, branch);
      // A full page may hide more: no module can vouch for PRs nobody read.
      if (open.length >= 100) throw new Error(`${repo} ${branch} has too many open pull requests to verify`);
      // Ship links a fix it filed from the task's own marker, before the task's `task.created` event may have landed.
      const taskMarkers = await markers(task);
      const answers = await Promise.all(
        [...host.registry.modules.values()]
          .filter((x) => x.manifest.provides?.includes("publish_facts"))
          .map(async (m) => {
            const r = await host.workers.invoke(m.name, "codehost:facts", { repo, branch, task, open, markers: taskMarkers }, FACTS_MS);
            if (!("ok" in r)) throw new Error(`${m.name} could not say who owns ${repo} ${branch}: ${r.why}`);
            const a = FactsAnswer.safeParse(r.value);
            if (!a.success) throw new Error(`${m.name} answered who owns ${repo} ${branch} out of shape`);
            return a.data;
          }),
      );
      const ship = answers.find((a) => a.ship)?.ship;
      // The write's task is the kernel's, never the module's; an adoption that lists no tasks (`filedOn` absent) can't be checked
      // against it, so it refuses rather than skip that check. An empty list is Ship's answer that no task may write yet.
      if (ship && ship.filedOn === undefined) throw new Error(`the adoption of ${repo}#${ship.number} names no task it was filed on`);
      if (ship) return { ship: { ...ship, task } };
      if (answers.some((a) => a.adopted)) return { adopted: true };
      if (answers.some((a) => a.handoff)) return { handoff: true };
      return unverifiedFacts(open, branch);
    },
  };
}

/**
 * Tells the code host about the pull request the kernel opens for the owner's own app code (`codehost:published`, to every module declaring
 * `provides: [pr_origin]`): the branch before it opens, so the PR is known as the install's own the moment it exists, and its number (and
 * head) once GitHub confirmed it. A module that errors throws: the publication is asked again, never opened unrecorded. No such module
 * loaded: nothing to tell.
 */
export function publicationRecorder(host: ModuleHost): (repo: string, branch: string, opened?: { number: number; head?: string }) => Promise<void> {
  return async (repo, branch, opened) => {
    for (const m of host.registry.modules.values()) {
      if (!m.manifest.provides?.includes("pr_origin")) continue;
      // The call speaks for the module's first connection, so the event it says (the PR opened) is the module's own like any it sends.
      const connection = Object.keys(m.manifest.connections ?? {})[0];
      const r = await host.workers.invoke(m.name, "codehost:published", { repo, branch, ...(opened ? { number: opened.number, ...(opened.head ? { head: opened.head } : {}) } : {}) }, FACTS_MS, connection ? { bound: { connection, account: "default" } } : {});
      if (!("ok" in r)) throw new Error(`${m.name} could not record the publication of ${repo} ${branch}: ${r.why}`);
    }
  };
}

const PublishCheck = z.strictObject({ repo: z.string().min(3).max(201), branch: z.string().min(1).max(255).optional() });
const MarkUntrusted = z.strictObject({ task: TaskId, why: z.string().min(1).max(500) });

/**
 * `codehost.publish_check`: whether the live call may change `repo` through the code host: never the instance repo, only
 * the install's repositories, and scoped work only where its `publish_scope` allows; opening a PR from `branch` also needs
 * the task's own branch namespace (`agent/<number>/…`) unless the agent holds the platform role. Asked by the code host's
 * writes before signing; the task is the call's own attempt's, never an argument. `sandbox.mark_untrusted`: marks a
 * task's code untrusted (a fork's PR), which only ever narrows what its sessions may do. Both are the code host's alone.
 */
export function bindCodeHostFns(host: ModuleHost, store: Store, ws: WorkspaceId, scope: Pick<PushScope, "listed" | "securityPrs" | "agentsOrgs" | "holderTools" | "instanceRepo" | "platform"> | undefined): void {
  const codeHost = (m: { manifest: { provides?: string[] | undefined } }) => m.manifest.provides?.includes("publish_facts") === true;
  host.registerHostFn(
    "codehost.publish_check",
    PublishCheck,
    async (call, args) => {
      const { repo, branch } = PublishCheck.parse(args);
      if (!scope) return refuse("not_wired", "pull requests need the install's publish settings (its protected repos), as pushes do");
      const instance = scope.instanceRepo();
      if (instance && instance.toLowerCase() === repo.toLowerCase()) return refuse("instance-repo", "the instance repo changes only through apply");
      if (!scope.listed(repo)) return refuse("repo_out_of_scope", `${repo} is not one of this install's repositories`);
      const ref = call.ref;
      // A module's own write (no task) changes a repo in scope; opening a PR is always a task's.
      if (!ref) return branch === undefined ? { ok: true } : refuse("not_allowed", "a pull request is a task's work");
      // Asked before the transaction: it may be a call to the Maintainer's worker.
      const listed = await scope.securityPrs(repo);
      return store.tx(async (tx) => {
        const task = TaskId.parse(ref.task);
        if (branch !== undefined && !scope.platform(ref.agent)) {
          const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ws, task]);
          const n = z.coerce.number().safeParse(rows[0]?.number);
          if (!n.success) return refuse("unknown_task", "the call's task is gone");
          if (!branch.startsWith(`agent/${n.data}/`)) return refuse("branch-namespace", `\`${branch}\` isn't this task's branch: name it \`agent/${n.data}/<topic>\` and publish again`);
        }
        return (await publishScopeRefusal(tx, ws, task, repo, scope, listed)) ?? { ok: true };
      });
    },
    codeHost,
  );
  // Whether the call's own task is one Ship filed for the PR's adoption (its fix tasks), asked of every module providing
  // `publish_facts`: such a task works on a PR it did not open, so the code host lets it edit that PR's text.
  host.registerHostFn(
    "codehost.filed_on",
    FiledAsk,
    async (call, args) => {
      const a = FiledAsk.parse(args);
      const task = call.ref?.task;
      if (!task) return { filed: false };
      const markers = await shipMarkersFor(store, ws)(TaskId.parse(task));
      const open = [{ number: a.number, repo: a.repo }];
      for (const m of host.registry.modules.values()) {
        if (!m.manifest.provides?.includes("publish_facts")) continue;
        const r = await host.workers.invoke(m.name, "codehost:facts", { repo: a.repo, branch: a.branch, task, open, markers }, FACTS_MS);
        if (!("ok" in r)) throw new HostRefused(`${m.name} could not say who owns ${a.repo} ${a.branch}: ${r.why}`);
        const f = FactsAnswer.safeParse(r.value);
        if (f.success && f.data.ship?.number === a.number && f.data.ship.filedOn?.includes(task)) return { filed: true };
      }
      return { filed: false };
    },
    codeHost,
  );
  host.registerHostFn(
    "sandbox.mark_untrusted",
    MarkUntrusted,
    async (_call, args) => {
      const { task, why } = MarkUntrusted.parse(args);
      return store.tx(async (tx) => {
        const { rows } = await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2", [ws, task]);
        if (!rows[0]) throw new HostRefused(`no task ${task} in this workspace`);
        await markUntrusted(tx, ws, task, why);
        return { ok: true };
      });
    },
    codeHost,
  );
}

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const RepairArgs = z.strictObject({
  repo: z.string().min(3).max(201),
  head: Sha,
  base: Sha,
  base_ref: z.string().min(1).max(255),
  entries: z.array(KeptEntry).max(100_000),
  globs: z.array(z.string().min(1).max(300)).max(200),
  ci_regenerates: z.boolean(),
});

/**
 * `codehost.repair_merge`: a conflict repair's merge commit tree, made in the kernel's git cache (`sandbox/repair.ts`): git's
 * merge of `head` and `base` with a repair check's kept files laid over it on generated paths and conflicted lockfiles only,
 * and how that tree differs from the base's. The code host's alone; it reads and writes only the cache (a merge's objects),
 * never the repository: the write that lands it is the code host's own, under the repo's publish scope.
 */
export function bindRepairFn(host: ModuleHost, git: GitCache, listed: (repo: string) => boolean): void {
  host.registerHostFn(
    "codehost.repair_merge",
    RepairArgs,
    async (_call, args) => {
      const a = RepairArgs.parse(args);
      if (!listed(a.repo)) throw new HostRefused(`${a.repo} is not one of this install's repositories`);
      try {
        return await git.repairMerge(a.repo, a.base_ref, { head: a.head, base: a.base, entries: a.entries, globs: a.globs, ciRegenerates: a.ci_regenerates });
      } catch (e) {
        throw new HostRefused(`the repair's merge could not be made: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`);
      }
    },
    (m) => m.manifest.provides?.includes("publish_facts") === true,
  );
}

const Maintained = z.object({ repos: z.array(z.object({ repo: z.string(), security_prs: z.boolean() })) });

/**
 * Where security fixes may open PRs: a maintained repo answers from its Maintainer entry (`security_prs`), asked live of the
 * module declaring `provides: [security_prs]`; a repo it does not list, or no such module, is the install's own list (`base`).
 * An answer that does not parse, or an error, says no (`false`), so unreadable settings never open a repo to security PRs.
 */
export function securityPrsFrom(host: ModuleHost | undefined, base: PushScope["securityPrs"]): (repo: string) => Promise<boolean | undefined> {
  const known = securityPrsKnown(host, base);
  return async (repo) => known(repo).catch(() => false);
}

/**
 * The models code review's gating reviews run (`review:models` of the module declaring `provides: [review_gate]`), which an
 * Engineer's box may call for its self-review (legacy's self-review ran the gate's models). None loaded, or an answer that
 * does not parse, is no models: the self-review then ends "incomplete" and the PR's own review stands.
 */
export function reviewModelsFrom(host: ModuleHost | undefined, resolve: (model: string) => string = (m) => m): () => Promise<string[]> {
  return async () => {
    const m = [...(host?.registry.modules.values() ?? [])].find((x) => x.manifest.provides?.includes("review_gate"));
    if (!host || !m) return [];
    const r = await host.workers.invoke(m.name, "review:models", {}, FACTS_MS);
    const list = "ok" in r ? z.array(z.string().min(1).max(200)).max(1000).safeParse(r.value) : undefined;
    // A role (`role:checker`) is allowed as the model it is on this install: the gateway resolves the box's call the same way.
    return list?.success ? [...new Set(list.data.map(resolve))] : [];
  };
}

const ReviewTargets = z.array(z.object({ engine: z.string().min(1).max(100), model: z.string().min(1).max(200), harness: z.string().min(1).max(100).optional() })).max(2000);

/** The gateway route a review engine's harness calls: Claude Code's Messages, the OpenAI-completion engines' chat, the rest Responses. */
function reviewRoute(engine: string, harness?: string): ReviewTarget["route"] {
  const e = engine.startsWith("skill:") ? harness ?? "" : engine;
  return e === "claude-code" ? "messages" : e === "codegenie" || e === "deepsec" ? "chat/completions" : "responses";
}

/**
 * Every review combo's engine and model (`review:targets` of the module declaring `provides: [review_gate]`): what the model canary
 * probes on each engine's route. None loaded is no targets; an answer that does not come or parse throws, never read as "none".
 */
export function reviewTargetsFrom(host: ModuleHost | undefined, resolve: (model: string) => string = (m) => m): () => Promise<ReviewTarget[]> {
  return async () => {
    const m = [...(host?.registry.modules.values() ?? [])].find((x) => x.manifest.provides?.includes("review_gate"));
    if (!host || !m) return [];
    const r = await host.workers.invoke(m.name, "review:targets", {}, FACTS_MS);
    const list = "ok" in r ? ReviewTargets.safeParse(r.value) : undefined;
    if (!list?.success) throw new Error(`code review's models could not be read from module ${m.name}`);
    const out = new Map<string, ReviewTarget>();
    // A role (`role:checker`) is allowed as the model it is on this install: the gateway resolves the box's call the same way.
    for (const t of list.data) {
      const model = resolve(t.model);
      out.set(`${t.engine}\u0000${t.harness ?? ""}\u0000${model}`, { ...t, model, route: reviewRoute(t.engine, t.harness) });
    }
    return [...out.values()];
  };
}

/** The same answer, but an unreadable setting rejects instead of saying no: a reader that must not mistake "unknown" for "off" (the scan's scope) waits and asks again. */
export function securityPrsKnown(host: ModuleHost | undefined, base: PushScope["securityPrs"]): (repo: string) => Promise<boolean | undefined> {
  return async (repo) => {
    const m = [...(host?.registry.modules.values() ?? [])].find((x) => x.manifest.provides?.includes("security_prs"));
    if (!host || !m) return base(repo);
    const r = await host.workers.invoke(m.name, "maintained:security_prs", {}, FACTS_MS);
    const answer = "ok" in r ? Maintained.safeParse(r.value) : undefined;
    if (!answer?.success) throw new Error("the Maintainer's security-PR setting could not be read");
    return answer.data.repos.find((x) => x.repo === repo.toLowerCase())?.security_prs ?? (await base(repo));
  };
}

/**
 * `codehost.create_check`: whether a repository may be created or shared under this name: never the instance repository's
 * (it changes only through apply). The code host's alone; it reads the install's settings and writes nothing.
 */
export function bindCreateCheckFn(host: ModuleHost, instanceRepo: (() => string | undefined) | undefined): void {
  host.registerHostFn(
    "codehost.create_check",
    z.strictObject({ repo: z.string().min(3).max(201) }),
    async (_call, args) => {
      const { repo } = z.strictObject({ repo: z.string() }).parse(args);
      // Without the install's publish settings the instance repository isn't known: nothing is created or shared.
      if (!instanceRepo) return refuse("no_publish_settings", "this install has no publish settings, so no repository can be created or shared to");
      return instanceRepo()?.toLowerCase() === repo.toLowerCase() ? refuse("instance-repo", "the instance repo changes only through apply") : { ok: true };
    },
    (m) => m.manifest.provides?.includes("publish_facts") === true,
  );
}

