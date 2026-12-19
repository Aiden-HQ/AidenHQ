import { HostFns } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import type { CheckRecipe, Manifest } from "@aidenhq/core-sdk";
import { checkInputKey, errText, Repo, SandboxId, TaskId, type WorkspaceId } from "../kinds/index.ts";
import { CHECK_INPUT_MAX, HostRefused, type LiveCall, type LoadedModule, type ModuleHost } from "../modhost/index.ts";
import { CheckSpec, KEPT_MAX, LocalRefused, storedKept, type GitCache, INSTANCE_WHY, isInstance, publishScopeRefusal, repoScope, taskBranchRefusal, type PushScope, type Binding, type CheckRequest, type CheckView, type CodeHost, type LocalChanges } from "../sandbox/index.ts";
import type { Store, Tx } from "../store/index.ts";

// The module host's side of check runs (phase 6's `runCheck`, `checkResult` and `verifyReceipt`), for any module that declares
// `checks:`; no module is named here. `checks.run` takes only the recipe's name: its command, folder and hash come from the
// calling module's installed manifest and files, never from the call, and the run name is that recipe's name. The receipt's
// `hash` binds the module, the recipe as declared and its folder's bytes, so no other module's (or older) recipe stands in.
// `checks.result` reads only the caller's own checks; `checks.verify` checks a receipt against the caller's binding, whose
// hash must be the recipe's as installed now; `checks.stop` stops its own running check; `checks.kept` serves the file a finished `keep: true` recipe left
// (/aidenhq-out/keep) to the module that ran it, and to no other.

export type Checks = {
  run(b: CheckRequest): Promise<SandboxId>;
  result(tx: Tx, ws: WorkspaceId, id: SandboxId): Promise<CheckView | undefined>;
  verify(receipt: unknown, binding: Binding): { ok: true } | { ok: false; why: string };
  // The file the finished run left at /aidenhq-out/keep (the box's data, never read by the kernel): undefined when there is
  // none, or it is over `max` bytes.
  kept(id: SandboxId, max: number): Promise<Uint8Array | undefined>;
};

// A kept file goes back whole in one host reply: a reply over REPLY_MAX once encoded (room for the frame) is none.
const REPLY_MAX = 15 * 1024 * 1024;

const RunArgs = HostFns["checks.run"].args;
// A repo's head is read within this, so a module call (whose own deadline is 30 s) always gets an answer for every repo.
const HEAD_MS = 20_000;
const HeadsArgs = HostFns["checks.heads"].args;
const InputArgs = HostFns["checks.input"].args;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const VerifyArgs = HostFns["checks.verify"].args;

/** The caller's recipe `name`, its folder (inside the module) and its hash. */
function recipeOf(m: LoadedModule, name: string): { decl: CheckRecipe; dir: string; hash: string } {
  const decl = m.manifest.checks?.[name];
  if (!decl) throw new HostRefused(`module ${m.name} declares no check ${name}`);
  const root = realpathSync(m.dir);
  let dir: string;
  try {
    dir = realpathSync(join(m.dir, decl.recipe));
  } catch {
    throw new HostRefused(`check ${name}'s recipe folder ${decl.recipe} is missing`);
  }
  if (!dir.startsWith(`${root}${sep}`) || !lstatSync(dir).isDirectory()) throw new HostRefused(`check ${name}'s recipe is not a folder inside module ${m.name}`);
  const h = createHash("sha256").update(JSON.stringify([m.name, name, decl])).update("\0");
  // Regular files only, as the box gets them (a link is never followed): each path, whether it is executable, its size and its bytes, in path order.
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true })
      .flatMap((e) => (e.isSymbolicLink() ? [] : e.isDirectory() ? walk(join(d, e.name)) : e.isFile() ? [join(d, e.name)] : []))
      .sort();
  for (const f of walk(dir)) {
    const st = statSync(f);
    h.update(relative(dir, f)).update(`\0${st.mode & 0o111 ? "x" : "-"}${st.size}\0`).update(readFileSync(f));
  }
  return { decl, dir, hash: h.digest("hex") };
}

const declaresChecks = (m: { manifest: { checks?: unknown } }) => m.manifest.checks !== undefined;

export function bindCheckFns(host: ModuleHost, d: { store: Store; ws: WorkspaceId; checks: Checks; codeHost: CodeHost; listed(repo: string): boolean; git?: Pick<GitCache, "remoteTip"> }): void {
  host.registerHostFn(
    "checks.run",
    RunArgs,
    async (call, args) => {
      const a = RunArgs.parse(args);
      const { decl, dir, hash } = recipeOf(call.module, a.check);
      // An official module may check any repo the code host reaches; any other only
      // the install's own repos.
      const listed = call.module.tier === "official" ? () => true : d.listed;
      if (!(await repoScope(a.repo, { codeHost: d.codeHost, listed }))) throw new HostRefused(`${a.repo} is not a repository this install's checks may read`);
      const spec = a.spec ?? {};
      // An input field names a file this module uploaded with `checks.input` (another module's, or none, refuses the run).
      for (const [k, kind] of Object.entries(decl.spec ?? {})) {
        if (kind !== "input" || !spec[k]) continue;
        const { rows } = await d.store.pool.query("select 1 from core.staged_files where workspace_id = $1 and module = $2 and key = $3", [d.ws, call.module.name, checkInputKey(spec[k])]);
        if (!rows.length) throw new HostRefused(`check ${a.check}'s input ${k} is no file this module uploaded (or it has expired): upload it again with checks.input`);
      }
      const recipe = {
        command: decl.argv, timeoutMs: decl.timeout_min * 60_000, readOnly: false, hash,
        ...(decl.images ? { images: true as const } : {}), ...(decl.model ? { model: true as const } : {}), ...(decl.cache ? { cache: true as const } : {}),
        kinds: decl.spec ?? {}, ...(decl.cwd_from ? { cwdFrom: decl.cwd_from } : {}),
      };
      // The spec is checked before anything is recorded: a malformed one is the caller's error, not a failed check.
      const parsed = CheckSpec.safeParse({ module: call.module.name, recipe, repo: a.repo, sha: a.sha, run: a.check, judge: null, policy: null, spec });
      if (!parsed.success) throw new HostRefused(parsed.error.issues.map((i) => i.message).join("; ").slice(0, 500));
      const id = await d.checks.run({ ws: d.ws, module: call.module.name, recipe: { ...recipe, judgeDir: dir }, repo: a.repo, sha: a.sha, run: a.check, spec, ...(a.key === undefined ? {} : { key: `${hash}:${a.key}` }) }).catch((e: unknown) => {
        throw new HostRefused(errText(e));
      });
      return { id, hash };
    },
    declaresChecks,
  );
  // The tip of each repo's branch (default: the repo's default branch), for a module that starts checks at the current head. A repo the
  // code host cannot reach answers its own `error`; the others still answer.
  host.registerHostFn(
    "checks.heads",
    HeadsArgs,
    async (call, args) => {
      const { repos } = HeadsArgs.parse(args);
      const listed = call.module.tier === "official" ? () => true : d.listed;
      const git = d.git;
      if (!git) throw new HostRefused("this install has no code host cache to read heads from");
      // Duplicate heads (several apps on one repo/branch) share one remote lookup; each reply still has its own HEAD_MS bound.
      const pendingBranches = new Map<string, Promise<string>>();
      const pendingTips = new Map<string, Promise<string | null>>();
      const defaultBranchOf = (repo: string): Promise<string> => {
        let pending = pendingBranches.get(repo);
        if (!pending) {
          pending = d.codeHost.defaultBranch(repo);
          pendingBranches.set(repo, pending);
        }
        return pending;
      };
      const tipOf = (repo: string, branch: string): Promise<string | null> => {
        const key = JSON.stringify([repo, branch]);
        let pending = pendingTips.get(key);
        if (!pending) {
          pending = git.remoteTip(repo, branch);
          pendingTips.set(key, pending);
        }
        return pending;
      };
      const headOf = async (repo: string, branch: string | undefined): Promise<{ repo: string; sha?: string; error?: string }> => {
        try {
          if (!(await repoScope(repo, { codeHost: d.codeHost, listed }))) return { repo, error: `${repo} is not a repository this install's checks may read` };
          const branchName = branch ?? (await defaultBranchOf(repo));
          const sha = await tipOf(repo, branchName);
          return sha ? { repo, sha } : { repo, error: `${repo} has no branch ${branchName}` };
        } catch (e) {
          return { repo, error: errText(e).slice(0, 300) };
        }
      };
      // Bounded, so one slow remote answers its own error and the others' heads still come back inside the caller's deadline.
      const bounded = (repo: string, branch: string | undefined) =>
        new Promise<{ repo: string; sha?: string; error?: string }>((resolve) => {
          const timer = setTimeout(() => resolve({ repo, error: `${repo}'s head was not read in ${HEAD_MS / 1000} s` }), HEAD_MS);
          void headOf(repo, branch).then((r) => (clearTimeout(timer), resolve(r)));
        });
      // Each answer names the branch it was asked for, so two apps on one repo's branches stay apart.
      return Promise.all(repos.map(async ({ repo, branch }) => ({ ...(await bounded(repo, branch)), ...(branch ? { branch } : {}) })));
    },
    declaresChecks,
  );
  // The repositories the install's apps build from (an app with none, or one the module's checks may not read, is left out), for a module that checks every one of them.
  host.registerHostFn(
    "checks.app_repos",
    HostFns["checks.app_repos"].args,
    async (call) => {
      // As `checks.heads`: a module that is not official sees only the repos this install's checks may read, never the whole app catalog.
      const listed = call.module.tier === "official" ? () => true : d.listed;
      const { rows } = await d.store.pool.query(
        `select a.name, coalesce(a.decl->>'own_repo', a.decl->>'repo') as repo, coalesce(a.decl->>'branch', 'main') as branch from core.apps a
           join core.modules m on m.workspace_id = a.workspace_id and m.name = a.module and m.state = 'loaded' and m.enabled
         where a.workspace_id = $1 and a.enabled order by a.name`,
        [d.ws],
      );
      return rows.flatMap((r) => (typeof r.repo === "string" && Repo.safeParse(r.repo).success && listed(r.repo) ? [{ app: String(r.name), repo: r.repo, ...(typeof r.branch === "string" && r.branch ? { branch: r.branch } : {}) }] : []));
    },
    declaresChecks,
  );
  // The bytes are kept under the calling module and the workspace in the staged-file store, so only this module's checks can name
  // them; they last as long as a staged file does.
  host.registerHostFn(
    "checks.input",
    InputArgs,
    async (call, args) => {
      const bytes = Buffer.from(InputArgs.parse(args).content, "utf8");
      if (bytes.length > CHECK_INPUT_MAX) throw new HostRefused(`a check input is 1 byte to ${CHECK_INPUT_MAX} bytes`);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await d.store.pool.query(
        `insert into core.staged_files (workspace_id, module, key, name, mime, bytes) values ($1, $2, $3, 'input', 'application/octet-stream', $4)
         on conflict (workspace_id, module, key) do update set bytes = excluded.bytes, created_at = now()`,
        [d.ws, call.module.name, checkInputKey(sha256), bytes],
      );
      return { sha256 };
    },
    declaresChecks,
  );
  host.registerHostFn(
    "checks.result",
    HostFns["checks.result"].args,
    async (call, args) => {
      const id = SandboxId.parse(HostFns["checks.result"].args.parse(args).id);
      return d.store.tx(async (tx) => {
        const { rows } = await tx.query("select spec->>'module' as module from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'check'", [d.ws, id]);
        // Another module's check reads as no check at all.
        if (rows[0]?.module !== call.module.name) throw new HostRefused(`no check ${id} of module ${call.module.name}`);
        const v = await d.checks.result(tx, d.ws, id);
        if (!v) throw new HostRefused(`no check ${id}`);
        // What the check's model calls cost: its own envelope's spend (a call still unsettled counts at its reservation).
        const spent = await tx.query("select coalesce(sum(coalesce(c.cost_usd, c.reserved_usd)), 0)::float8 as usd from core.sandboxes s join core.spend c on c.workspace_id = s.workspace_id and c.parent_id = s.envelope where s.workspace_id = $1 and s.id = $2", [d.ws, id]);
        return { ...v, spent_usd: Number(spent.rows[0]?.usd ?? 0) };
      });
    },
    declaresChecks,
    true,
  );
  // The caller's own check, no longer wanted (a review of a head the PR has left): its box is stopped to save the spend, as any
  // sandbox with a stop reason is (the reconciler's desired run). A finished check, and a repeat, change nothing.
  host.registerHostFn(
    "checks.stop",
    HostFns["checks.stop"].args,
    async (call, args) => {
      const id = SandboxId.parse(HostFns["checks.stop"].args.parse(args).id);
      return d.store.tx(async (tx) => {
        const { rows } = await tx.query("select state, spec->>'module' as module from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'check' for update", [d.ws, id]);
        if (rows[0]?.module !== call.module.name) throw new HostRefused(`no check ${id} of module ${call.module.name}`);
        if (rows[0]?.state === "exited" || rows[0]?.state === "collected") return { stopped: false };
        await tx.query("update core.sandboxes set stop_reason = coalesce(stop_reason, 'superseded'), updated_at = now() where workspace_id = $1 and id = $2", [d.ws, id]);
        await tx.query("select pg_notify('sandbox', $1)", [id]);
        return { stopped: true };
      });
    },
    declaresChecks,
  );
  host.registerHostFn(
    "checks.kept",
    HostFns["checks.kept"].args,
    async (call, args) => {
      const id = SandboxId.parse(HostFns["checks.kept"].args.parse(args).id);
      const row = await d.store.tx(async (tx) => {
        const { rows } = await tx.query("select spec->>'module' as module, spec->>'run' as run from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'check'", [d.ws, id]);
        // Another module's check reads as no check at all.
        if (rows[0]?.module !== call.module.name) throw new HostRefused(`no check ${id} of module ${call.module.name}`);
        return { run: String(rows[0]?.run), view: await d.checks.result(tx, d.ws, id) };
      });
      if (call.module.manifest.checks?.[row.run]?.keep !== true) throw new HostRefused(`check ${row.run} keeps no file (its recipe declares no keep)`);
      // Only a run that ended with its receipt: while the box runs, its out folder is still its own to change.
      if (!row.view?.receipt) throw new HostRefused(`check ${id} has not finished with a receipt, so what it kept is not served`);
      // The row's copy comes first (stored before the folder goes); a launcher miss rechecks the row, since the reconciler
      // may have stored and purged between that read and this one.
      let got = (await storedKept(d.store, d.ws, id))?.kept;
      if (got === undefined) {
        got = await d.checks.kept(id, KEPT_MAX).catch((e: unknown) => {
          throw new HostRefused(`check ${id}'s kept file could not be read: ${errText(e).slice(0, 200)}`);
        });
        if (got === undefined) got = (await storedKept(d.store, d.ws, id))?.kept;
      }
      if (got === undefined) return { none: true };
      try {
        const kept = utf8.decode(got);
        return Buffer.byteLength(JSON.stringify(kept)) > REPLY_MAX ? { none: true } : { kept };
      } catch {
        throw new HostRefused(`check ${id} kept a file that isn't UTF-8 text`);
      }
    },
    declaresChecks,
  );
  host.registerHostFn(
    "checks.verify",
    VerifyArgs,
    async (call, args) => {
      const a = VerifyArgs.parse(args);
      // The hash must be the recipe the check ran: the one the kernel recorded in the check's own row when it launched it (the box cannot write the row, and a
      // release landing while it ran changes nothing), or, with no check named, the caller's recipe as installed now. A receipt of another recipe or module never passes.
      const ran = a.id === undefined
        ? recipeOf(call.module, a.binding.run).hash
        : (await d.store.pool.query("select spec->'recipe'->>'hash' as hash from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'check' and spec->>'module' = $3 and spec->>'run' = $4", [d.ws, a.id, call.module.name, a.binding.run])).rows[0]?.hash;
      if (ran !== a.binding.hash) return { ok: false, why: "it was checked by another version of the recipe" };
      if (a.id !== undefined && z.looseObject({ check: z.string() }).safeParse(a.receipt).data?.check !== a.id) return { ok: false, why: "it is another check's receipt" };
      return d.checks.verify(a.receipt, a.binding);
    },
    declaresChecks,
    // Without a check id, verify hashes the recipe's files in the kernel.
    (a) => typeof a === "object" && a !== null && "id" in a && typeof a.id === "string" && a.id.length > 0,
  );
}

type LocalScope = Pick<PushScope, "securityPrs" | "agentsOrgs" | "holderTools" | "instanceRepo" | "platform">;
const CreateArgs = HostFns["codehost.local_create"].args;
const OpenArgs = HostFns["codehost.local_open"].args;
const ReadArgs = HostFns["codehost.local_read"].args;
const CloseArgs = HostFns["codehost.local_close"].args;
const MergeArgs = HostFns["codehost.local_merge"].args;

/**
 * The local code host's powers over the bare repos of org `local`, for a module holding the `local_repos` power: create a repo,
 * open (or move) a change request from a branch, read one, close one, and merge one. A merge lands only the head it names, and only
 * when the check `check` the caller started (`id`) passed on that exact head: the kernel reads its receipt and verifies it
 * against the caller's recipe as installed now, under the repo's lock, before the compare-and-swap.
 */
export function bindLocalRepoFns(host: ModuleHost, d: { store: Store; ws: WorkspaceId; changes: LocalChanges; checks: Checks; scope: LocalScope | undefined }): void {
  const declared = (m: { manifest: Pick<Manifest, "powers"> }) => m.manifest.powers?.includes("local_repos") === true;
  const local = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      throw e instanceof LocalRefused ? new HostRefused(e.message) : e;
    }
  };
  // A change to the repos is only ever the executor sending the module's own reviewed write, never a read or a hook; never the
  // instance repo, which changes only through apply. `dry`: the same checks with nothing changed, for the write's `hook:args`.
  const writing = (call: LiveCall, repo: string, dry: boolean | undefined) => {
    if (!dry && !call.execute) throw new HostRefused("the local repos change only through the module's own write");
    if (!d.scope) throw new HostRefused("changes need the install's publish settings (its protected repos), as pushes do");
    if (isInstance(d.scope.instanceRepo(), repo)) throw new HostRefused(INSTANCE_WHY);
    return d.scope;
  };
  host.registerHostFn(
    "codehost.local_create",
    CreateArgs,
    async (call, args) => {
      const { repo, dry } = CreateArgs.parse(args);
      writing(call, repo, dry);
      return dry ? { ok: true } : local(() => d.changes.create(repo));
    },
    declared,
  );
  // As a GitHub PR opens: a task's work, from the task's own branch namespace (unless its agent holds the platform role), and
  // scoped (security) work only where its publish scope allows.
  host.registerHostFn(
    "codehost.local_open",
    OpenArgs,
    async (call, args) => {
      const a = OpenArgs.parse(args);
      const scope = writing(call, a.repo, a.dry);
      const ref = call.ref;
      if (!ref) throw new HostRefused("a change request is a task's work");
      const task = TaskId.parse(ref.task);
      // The Maintainer's answer for the repo, asked before the transaction (it may be a call to a module's worker).
      const listed = await scope.securityPrs(a.repo);
      const refused = await d.store.tx(async (tx) => {
        if (!scope.platform(ref.agent)) {
          const n = z.coerce.number().safeParse((await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [d.ws, task])).rows[0]?.number);
          if (!n.success) return "the call's task is gone";
          const outside = taskBranchRefusal(a.branch, n.data);
          if (outside) return outside;
        }
        return (await publishScopeRefusal(tx, d.ws, task, a.repo, scope, listed))?.why;
      });
      if (refused) throw new HostRefused(refused);
      if (a.dry) return local(async () => ((await d.changes.tip(a.repo, a.branch)) ? { ok: true } : Promise.reject(new LocalRefused(`${a.repo} has no branch ${a.branch}: push it first`))));
      return local(() => d.changes.open(a.repo, a.branch, { ...(a.title ? { title: a.title } : {}), ...(a.body ? { body: a.body } : {}) }, task));
    },
    declared,
  );
  host.registerHostFn("codehost.local_read", ReadArgs, async (_call, args) => local(() => d.changes.read(ReadArgs.parse(args).repo, ReadArgs.parse(args).number)), declared);
  // Closes an open change request without merging it (an abandoned change); `dry` reads whether it could.
  host.registerHostFn(
    "codehost.local_close",
    CloseArgs,
    async (call, args) => {
      const a = CloseArgs.parse(args);
      const scope = writing(call, a.repo, a.dry);
      // As opening one: a scoped (security) task closes changes only where its publish scope allows.
      const ref = call.ref;
      if (!ref) throw new HostRefused("closing a change request is a task's work");
      const task = TaskId.parse(ref.task);
      const listed = await scope.securityPrs(a.repo);
      const refused = await d.store.tx((tx) => publishScopeRefusal(tx, d.ws, task, a.repo, scope, listed));
      if (refused) throw new HostRefused(refused.why);
      return local(async () => {
        if (!a.dry) return d.changes.close(a.repo, a.number);
        const c = await d.changes.read(a.repo, a.number);
        if (c.state !== "open") throw new LocalRefused(`change ${a.number} of ${a.repo} is ${c.state}`);
        return { ok: true };
      });
    },
    declared,
  );
  host.registerHostFn(
    "codehost.local_merge",
    MergeArgs,
    async (call, args) => {
      const a = MergeArgs.parse(args);
      writing(call, a.repo, a.dry);
      const { hash } = recipeOf(call.module, a.check);
      // The check the caller started passed on exactly this head, by a receipt the kernel signed for this module's recipe as it is now.
      const verified = async (head: string) => {
        const view = await d.store.tx(async (tx) => {
          const { rows } = await tx.query("select spec->>'module' as module from core.sandboxes where workspace_id = $1 and id = $2 and kind = 'check'", [d.ws, a.id]);
          return rows[0]?.module === call.module.name ? d.checks.result(tx, d.ws, SandboxId.parse(a.id)) : undefined;
        });
        if (!view) return `no check ${a.id} of this module`;
        if (!view.receipt) return view.state === "exited" ? "its check ended with no receipt" : "its check has not finished";
        if (view.receipt.check !== a.id) return "it is another check's receipt";
        const v = d.checks.verify(view.receipt, { repo: a.repo, head, run: a.check, hash });
        return v.ok ? undefined : `its ${a.check} check's receipt is refused: ${v.why}`;
      };
      if (a.dry) {
        return local(async () => {
          const c = await d.changes.read(a.repo, a.number);
          if (c.state !== "open") throw new LocalRefused(`change ${a.number} of ${a.repo} is ${c.state}`);
          if (c.head !== a.head) throw new LocalRefused(`change ${a.number} of ${a.repo} moved since it was asked for (head-moved): it is ${c.head.slice(0, 12)} now`);
          const why = await verified(a.head);
          if (why) throw new LocalRefused(`checks-not-green: ${why}`);
          return { ok: true };
        });
      }
      return local(() => d.changes.land(a.repo, a.number, a.head, verified));
    },
    declared,
  );
}
