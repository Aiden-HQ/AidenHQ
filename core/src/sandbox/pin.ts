import { z } from "zod";
import { errText, refuse, type AttemptRef, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { Executor, ToolCall } from "../writes/index.ts";
import type { CodeHost } from "./codehost.ts";
import type { GitCache } from "./git.ts";
import { changeDigest, changeRefusal, pinChange, runningPin } from "./propose.ts";

// `code.pin_module`: a local module put at the instance main's commit for it, landing nothing: main already holds the files (a
// commit made straight to main, or an agent's propose_module). `change` is what the pin changes in what runs, for the reviewer.
// A local module name as the pin loader takes one (modhost/fetch.ts).
const PinArgs = z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/) }).strict();
const PinPrepared = z.object({ name: z.string(), repo: z.string(), branch: z.string(), sha: z.string(), from: z.string().nullable(), change: z.string(), change_digest: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();

// `pin`: puts the instance's local module at a landed commit (its pinned source), answering the problem when it can't.
export type Pinner = (name: string, sha: string, current?: () => Promise<boolean>) => Promise<string | undefined>;

/** Pins `name` at `sha` while it still runs `from` (or `sha` already): the reason when it could not. */
export async function pinAt(k: { store: Store; pin?: Pinner }, ws: WorkspaceId, p: { name: string; sha: string; from: string | null }): Promise<string | undefined> {
  if (!k.pin) return "this install pins no local modules";
  const unmoved = async () => [p.from, p.sha].includes(await runningPin(k.store, ws, p.name));
  return k.pin(p.name, p.sha, unmoved).catch((e: unknown) => (e instanceof Error ? e.message.slice(0, 300) : "the pin failed"));
}

type PinKit = {
  store: Store;
  git: GitCache;
  codeHost: CodeHost;
  instanceRepo(): string | undefined;
  pin?: Pinner;
  // An agent's proposal follows its task's rules: a trusted task, and the security rule on the instance repo.
  proposalRefusal(ws: WorkspaceId, task: string): Promise<Refusal | undefined>;
};

export function pinHandler(k: PinKit) {
  const { store, git } = k;
  return {
    args: PinPrepared,
    task: true,
    // A local module pinned at what the instance's main holds for it, the change from its running pin bound for the reviewer.
    async prepare(ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }): Promise<{ args: unknown } | Refusal> {
      if (!ref) return refuse("not_allowed", "a pin is an agent's, from its own task");
      const bad = await k.proposalRefusal(c.ws, ref.task);
      if (bad) return bad;
      const args = PinArgs.safeParse(c.args);
      if (!args.success) return refuse("bad_args", "pass { name }: the local module to pin at the instance's main");
      const { name } = args.data;
      try {
        const taken = (await store.pool.query("select tier from core.modules where workspace_id = $1 and name = $2 and tier <> 'local'", [c.ws, name])).rows[0];
        if (taken) return refuse("not_local", `${name} is a ${String(taken.tier)} module: only a local module is pinned from the instance repository`);
        const repo = k.instanceRepo();
        if (!repo || !(await k.codeHost.reachable(repo))) return refuse("no_instance_repo", "this install has no instance repository the kernel can reach");
        const { head, defaultBranch } = await git.fetch(repo);
        if (!(await git.tree(repo, head, `modules/${name}`, 0))) return refuse("module_removed", `the instance's main has no modules/${name}/: a module is turned off on the board's Add page, under Installed`);
        const change = await pinChange({ store, git }, { ws: c.ws, repo, name, to: head });
        if (!change.files.length) return refuse("nothing_to_pin", `${name} already runs what the instance's main holds for it`);
        return changeRefusal(change) ?? { args: PinPrepared.parse({ name, repo, branch: defaultBranch, sha: head, from: change.from, change: change.diff, ...(change.diff ? { change_digest: changeDigest(change.diff) } : {}) }) };
      } catch (e) {
        return refuse("pin_unavailable", `the pin could not be checked, so nothing changed: ${errText(e).slice(0, 300)}`);
      }
    },
    // The reviewed pin, sent only while the module still runs what the review measured from and the commit is on main.
    async send(w: Parameters<Executor["execute"]>[0], p: z.infer<typeof PinPrepared>, row: { task_id: string | null }): ReturnType<Executor["execute"]> {
      const done = { outcome: "delivered" as const, result: { module: p.name, commit: p.sha } };
      try {
        const bad = row.task_id ? await k.proposalRefusal(w.ws, row.task_id) : undefined;
        if (bad) return { outcome: "failed", error: bad.why };
        const now = await runningPin(store, w.ws, p.name);
        if (now === p.sha) return done;
        if (now !== p.from) return { outcome: "failed", error: `${p.name} was pinned again since this pin was read, so what it reviewed is not what would run: pin again` };
        if (k.instanceRepo() !== p.repo) return { outcome: "failed", error: "the instance repository changed since this pin was read: pin again" };
        const { defaultBranch } = await git.fetch(p.repo);
        const tip = await git.resolve(p.repo, `refs/heads/${p.branch}`);
        if (defaultBranch !== p.branch || !tip || !(await git.descends(p.repo, p.sha, tip))) return { outcome: "failed", error: `${p.sha.slice(0, 12)} is no longer on the instance's main: pin again` };
        const why = await pinAt(k, w.ws, p);
        return why ? { outcome: "failed", error: `the module could not be pinned: ${why}` } : done;
      } catch (e) {
        return { outcome: "failed", error: `nothing was pinned: ${errText(e).slice(0, 300)}` };
      }
    },
    async status(w: { ws: WorkspaceId }, p: z.infer<typeof PinPrepared>): Promise<"unknown" | { state: "delivered"; result: unknown }> {
      return (await runningPin(store, w.ws, p.name)) === p.sha ? { state: "delivered", result: { module: p.name, commit: p.sha } } : "unknown";
    },
  };
}
