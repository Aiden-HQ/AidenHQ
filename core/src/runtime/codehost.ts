import { z } from "zod";
import { refuse, TaskId, type WorkspaceId } from "../kinds/index.ts";
import { HostRefused, type ModuleHost } from "../modhost/index.ts";
import { markUntrusted, publishScopeRefusal, type PublishFacts, type PushScope } from "../sandbox/index.ts";
import type { Store } from "../store/index.ts";

// The kernel's side of the code host module: who owns a branch's open PRs (`publish_facts`, answered by the module that
// declares it), and the two host functions its writes need. The module is named nowhere here: whichever loaded module
// declares `provides: [publish_facts]` answers.

const FACTS_MS = 20_000;
const FactsAnswer = z.strictObject({ adopted: z.boolean().optional(), handoff: z.boolean().optional() });

/**
 * Phase 6's `PublishFacts` bound to the module's op `codehost:facts`. A branch the module says this task owns (it opened
 * the PR, or took it over) is adopted or handed off; anything else falls to `floor`, which refuses a push onto any open
 * PR nobody can verify. A module that errors, times out or answers out of shape throws: the push is refused, never read
 * as "no open PR".
 */
export function moduleFacts(host: ModuleHost, floor: PublishFacts): PublishFacts {
  return {
    async facts(repo, branch, task) {
      const m = [...host.registry.modules.values()].find((x) => x.manifest.provides?.includes("publish_facts"));
      if (!m) return floor.facts(repo, branch, task);
      const r = await host.workers.invoke(m.name, "codehost:facts", { repo, branch, task }, FACTS_MS);
      if (!("ok" in r)) throw new Error(`${m.name} could not say who owns ${repo} ${branch}: ${r.why}`);
      const a = FactsAnswer.safeParse(r.value);
      if (!a.success) throw new Error(`${m.name} answered who owns ${repo} ${branch} out of shape`);
      if (a.data.adopted) return { adopted: true };
      if (a.data.handoff) return { handoff: true };
      return floor.facts(repo, branch, task);
    },
  };
}

const PublishCheck = z.strictObject({ repo: z.string().min(3).max(201), branch: z.string().min(1).max(255) });
const MarkUntrusted = z.strictObject({ task: TaskId, why: z.string().min(1).max(500) });

/**
 * `codehost.publish_check`: whether the live call's task may open a PR from `branch` of `repo`, by the rules a push of that
 * branch meets: never the instance repo, only the task's own branch namespace (`agent/<number>/…`) unless the agent holds
 * the platform role, and scoped work only where its `publish_scope` allows. Asked by the code host's PR writes before
 * signing; the task is the call's own attempt's, never an argument. `sandbox.mark_untrusted`: marks a task's code untrusted (a fork's PR), which only ever
 * narrows what its sessions may do.
 */
export function bindCodeHostFns(host: ModuleHost, store: Store, ws: WorkspaceId, scope: Pick<PushScope, "securityPrs" | "agentsOrgs" | "holderTools" | "instanceRepo" | "platform">): void {
  host.registerOpNamespace("codehost", z.enum(["facts"]));
  host.registerHostFn(
    "codehost.publish_check",
    PublishCheck,
    async (call, args) => {
      const { repo, branch } = PublishCheck.parse(args);
      const ref = call.ref;
      if (!ref) throw new HostRefused("publishing is an agent's work: there is no task to check");
      const instance = scope.instanceRepo();
      if (instance && instance.toLowerCase() === repo.toLowerCase()) return refuse("instance-repo", "the instance repo changes only through apply");
      return store.tx(async (tx) => {
        const task = TaskId.parse(ref.task);
        const { rows } = await tx.query("select number from core.tasks where workspace_id = $1 and id = $2", [ws, task]);
        const n = z.coerce.number().safeParse(rows[0]?.number);
        if (!n.success) return refuse("unknown_task", "the call's task is gone");
        if (!scope.platform(ref.agent) && !branch.startsWith(`agent/${n.data}/`)) return refuse("branch-namespace", `\`${branch}\` isn't this task's branch: name it \`agent/${n.data}/<topic>\` and publish again`);
        return (await publishScopeRefusal(tx, ws, task, repo, scope)) ?? { ok: true };
      });
    },
    (m) => m.manifest.provides?.includes("publish_facts") === true,
  );
  host.registerHostFn(
    "sandbox.mark_untrusted",
    MarkUntrusted,
    async (_call, args) => {
      const { task, why } = MarkUntrusted.parse(args);
      await store.tx((tx) => markUntrusted(tx, ws, task, why));
      return { ok: true };
    },
    (m) => m.tier === "official",
  );
}
