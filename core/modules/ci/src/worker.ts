import { defineModule, objectSchema, text, z, type HostApi } from "@aidenhq/core-sdk";
import { plan } from "./plan.ts";

// The ci module's worker: the runner plan the kernel's runner reconciler asks for (`runners:plan`), and the same plan as
// the owner's read tool. The kernel's own state (a refused registration, an org the sign-in can't serve) reaches the owner
// as a GitHub connection need and a notice.
const KEYS = ["ci_runners", "ci_runner_repos", "ci_org_runner_group"] as const;
const Got = z.record(z.string(), z.object({ value: z.unknown() }).loose().optional());

async function planOf(ctx: HostApi) {
  const got = Got.parse(await ctx.host("settings.read", { keys: [...KEYS] }));
  const v = (k: (typeof KEYS)[number]) => text(got[k]?.value);
  return plan({ runners: v("ci_runners"), repos: v("ci_runner_repos"), group: v("ci_org_runner_group") });
}

const DECLARED = {
  ci: {
    ci_runners: {
      description: "The CI runners the settings ask for: the runners to keep ready per org (one job each, in a fresh container), the runner group other orgs' runners join, and the repos whose jobs they take, with a note on which orgs wait for a group.",
      input_schema: objectSchema({}),
    },
  },
};

export default defineModule({
  hooks: { tools: () => DECLARED },
  tools: {
    ci: {
      ci_runners: async (_input, ctx) => {
        const p = await planOf(ctx);
        return {
          runners: p.runners,
          group: p.group || null,
          repos: p.repos,
          note: "The fleet org's runners join its Default group and take any of its repos' jobs; another org's runners join the group above and wait while it is empty.",
        };
      },
    },
  },
  ops: {
    runners: async (rest, _input, ctx) => {
      if (rest !== "plan") throw new Error(`ci answers no runners:${rest}`);
      return planOf(ctx);
    },
  },
});
