import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { refuse, TaskId, type WorkspaceId } from "../kinds/index.ts";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";
import { KeptEntry, markUntrusted, publishScopeRefusal, unverifiedFacts, type CodeHost, type GitCache, type PublishFacts, type PushScope } from "../sandbox/index.ts";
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
const FactsAnswer = z.strictObject({ adopted: z.boolean().optional(), handoff: z.boolean().optional(), ship: ShipFacts.optional() });

/**
 * Phase 6's `PublishFacts` bound to the op `codehost:facts` of every loaded module that declares `provides:
 * [publish_facts]` (the code host's own PRs, Ship's adoptions). An adoption a module reports wins (its generation and
 * head are checked); then a branch whose open PRs (as the kernel read them) a module says are all this task's is adopted
 * or handed off; anything else falls to phase 6's floor, which refuses a push onto any open PR nobody can verify. A module that errors,
 * times out or answers out of shape throws: the push is refused, never read as "no open PR".
 */
export function moduleFacts(host: ModuleHost, codeHost: CodeHost): PublishFacts {
  return {
    async facts(repo, branch, task) {
      // The open PRs on the branch, read by the kernel: a module vouches for every one of them or for none.
      const open = await codeHost.openPulls(repo, branch);
      // A full page may hide more: no module can vouch for PRs nobody read.
      if (open.length >= 100) throw new Error(`${repo} ${branch} has too many open pull requests to verify`);
      const answers = await Promise.all(
        [...host.registry.modules.values()]
          .filter((x) => x.manifest.provides?.includes("publish_facts"))
          .map(async (m) => {
            const r = await host.workers.invoke(m.name, "codehost:facts", { repo, branch, task, open }, FACTS_MS);
            if (!("ok" in r)) throw new Error(`${m.name} could not say who owns ${repo} ${branch}: ${r.why}`);
            const a = FactsAnswer.safeParse(r.value);
            if (!a.success) throw new Error(`${m.name} answered who owns ${repo} ${branch} out of shape`);
            return a.data;
          }),
      );
      const ship = answers.find((a) => a.ship)?.ship;
      // The write's task is the kernel's, never the module's; an adoption that names no task it was filed on can't be
      // checked against the write's, so it refuses rather than skip that check.
      if (ship && !ship.filedOn?.length) throw new Error(`the adoption of ${repo}#${ship.number} names no task it was filed on`);
      if (ship) return { ship: { ...ship, task } };
      if (answers.some((a) => a.adopted)) return { adopted: true };
      if (answers.some((a) => a.handoff)) return { handoff: true };
      return unverifiedFacts(open, branch);
    },
  };
}

const ReviewAsk = z.strictObject({ repo: z.string().min(3).max(201), number: z.number().int().positive(), head: z.string().regex(/^[0-9a-f]{40}$/) });
const ReviewVerdict = z.looseObject({ verdict: z.enum(["pass", "wait"]), reasons: z.array(z.looseObject({ code: z.string(), text: z.string() })), open_important: z.number().int().min(0).optional(), tier: z.string().max(40).optional() });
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
  host.registerOpNamespace("codehost", z.enum(["facts"]));
  host.registerOpNamespace("review", z.literal("gate"));
  host.registerOpNamespace("maintained", z.literal("security_prs"));
  // Code review's verdict on a PR's head, from the module declaring `provides: [review_gate]`; none loaded (code review
  // off, or failed to load) is `{ none: true }`, which the merge rule reads as no verdict. An error or an answer out of
  // shape refuses, so the merge never reads it as a pass.
  host.registerHostFn(
    "codehost.review_gate",
    ReviewAsk,
    async (_call, args) => {
      const ask = ReviewAsk.parse(args);
      const m = [...host.registry.modules.values()].find((x) => x.manifest.provides?.includes("review_gate"));
      if (!m) return { none: true };
      const r = await host.workers.invoke(m.name, "review:gate", ask, FACTS_MS);
      if (!("ok" in r)) throw new HostRefused(`${m.name} could not give its verdict: ${r.why}`);
      const v = ReviewVerdict.safeParse(r.value);
      if (!v.success) throw new HostRefused(`${m.name}'s verdict is out of shape`);
      // Its important findings still open and the head's tier, when it says them: facts for the merge's caller, never the verdict.
      return { verdict: v.data.verdict, reasons: v.data.reasons.map((x) => ({ code: x.code, text: x.text })), ...(v.data.open_important === undefined ? {} : { open_important: v.data.open_important }), ...(v.data.tier === undefined ? {} : { tier: v.data.tier }) };
    },
    codeHost,
  );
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
  return async (repo) => {
    const m = [...(host?.registry.modules.values() ?? [])].find((x) => x.manifest.provides?.includes("security_prs"));
    if (!host || !m) return base(repo);
    const r = await host.workers.invoke(m.name, "maintained:security_prs", {}, FACTS_MS);
    const answer = "ok" in r ? Maintained.safeParse(r.value) : undefined;
    if (!answer?.success) return false;
    return answer.data.repos.find((x) => x.repo === repo.toLowerCase())?.security_prs ?? (await base(repo));
  };
}

// A new fleet repository's first commit: the app starter and, while the ci module is loaded, its CI template (its self-hosted
// runners exist only then), read from the module folders this kernel runs (legacy `seedApp`'s `git archive` of the product at
// the instance's pin). Each folder's `.gitattributes` `export-ignore` leaves out what an app never carries.
const SEEDS = [
  { module: "apps-platform", folder: "starter", always: true },
  { module: "ci", folder: "template", always: false },
] as const;

const glob = (pattern: string) => pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
/**
 * The paths a folder leaves out of a new repository: what its `.gitattributes` marks `export-ignore` and what its `.gitignore`
 * names (build output a working copy may hold), each a name, a folder or a `*` glob over one segment; a name without a slash
 * matches at any depth, one with a slash from the folder's root. Negations are not read.
 */
function exportIgnored(root: string): (path: string) => boolean {
  const lines = (name: string) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8").split("\n") : []).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("!"));
  const patterns = [
    ...lines(".gitattributes").flatMap((l) => {
      const [pattern, ...attrs] = l.split(/\s+/);
      return pattern && attrs.includes("export-ignore") ? [pattern] : [];
    }),
    ...lines(".gitignore"),
  ];
  // `name/` names a folder only: a regular file called `name` is kept (its tail needs the slash).
  const rules = patterns.map((p) => {
    const folder = p.endsWith("/");
    const anchored = p.replace(/\/$/, "").includes("/");
    return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${glob(p.replace(/^\//, "").replace(/\/$/, ""))}${folder ? "/" : "(?:/|$)"}`);
  });
  return (path) => rules.some((r) => r.test(path));
}

type SeedFile = { path: string; mode: "100644" | "100755"; text: string };
/** The files of `root`, UTF-8 text only (a binary file or a link can't ride a tree request, so a folder holding one refuses). */
export function seedFiles(root: string): SeedFile[] {
  const ignored = exportIgnored(root);
  const out: SeedFile[] = [];
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, e.name);
      const rel = relative(root, p);
      if (e.name === ".git" || e.name === "node_modules" || ignored(rel)) continue;
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        const bytes = readFileSync(p);
        let text: string;
        try {
          text = decode.decode(bytes);
        } catch {
          throw new Error(`${rel} is not text`);
        }
        if (text.includes("\0")) throw new Error(`${rel} is not text`);
        out.push({ path: rel, mode: st.mode & 0o111 ? "100755" : "100644", text });
      } else throw new Error(`${rel} is not a plain file`);
    }
  };
  walk(root);
  return out;
}

/**
 * `codehost.seed_files`: what a new fleet repository starts with (see above). The code host's alone; it reads this kernel's own
 * module folders and writes nothing. Answers `ci` too, so the commit's message says what it holds.
 */
export function bindSeedFn(host: ModuleHost, instanceRepo: (() => string | undefined) | undefined): void {
  // `codehost.create_check`: whether a repository may be created under this name: never the instance repository's (it changes only through apply).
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
  host.registerHostFn(
    "codehost.seed_files",
    z.strictObject({}),
    async () => {
      const files: SeedFile[] = [];
      let ci = false;
      for (const s of SEEDS) {
        const m = host.registry.modules.get(s.module);
        if (!m) {
          if (s.always) throw new HostRefused(`the ${s.module} module is not loaded, so there is no app starter to copy`);
          continue;
        }
        try {
          files.push(...seedFiles(join(m.dir, s.folder)));
        } catch (e) {
          throw new HostRefused(`the ${s.module} module's ${s.folder} cannot be copied: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (s.module === "ci") ci = true;
      }
      return { files, ci };
    },
    (m) => m.manifest.provides?.includes("publish_facts") === true,
  );
}
