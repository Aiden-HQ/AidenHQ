import { defineModule, type HostApi } from "@aidenhq/core-sdk";
import { changes, desiredOrgs, type Recorded } from "./plan.ts";

// The ci module's worker: the runner plan (read) and the subscriber that keeps the registrations in step with the
// settings. A registration is a `call` effect the kernel dispatches as the Engineer's granted work; the token it returns
// goes to the updater, never into a row here.
const GITHUB = "github";
const TOOL = "runner_registration_token";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

async function setting(ctx: HostApi, key: string): Promise<unknown> {
  return ctx.host("settings.get", { key });
}

async function desired(ctx: HostApi) {
  const [slots, repos, group, fleetOrg] = await Promise.all([setting(ctx, "ci_runners"), setting(ctx, "ci_runner_repos"), setting(ctx, "ci_org_runner_group"), setting(ctx, "github_fleet_org")]);
  const n = typeof slots === "number" ? slots : 0;
  return { slots: n, group: text(group), orgs: desiredOrgs({ slots: n, fleetOrg: text(fleetOrg), repos: text(repos) }) };
}

async function recorded(q: HostApi["db"]["query"]): Promise<Recorded> {
  const { rows } = await q("select org, state from runners order by org");
  return rows.flatMap((r) => (typeof r.org === "string" && (r.state === "requested" || r.state === "removed") ? [{ org: r.org, state: r.state }] : []));
}

type Delivered = { position: string; kind: string };
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.kind === "string";

/** The settings changed: one registration request per org that now needs a runner, one removal per org that no longer does. */
async function sync(input: unknown, ctx: HostApi) {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const last = events.at(-1);
  if (!last) return [];
  const want = await desired(ctx);
  return ctx.db.tx(async ({ query }) => {
    // A position already delivered returns the effects it returned before.
    const prior = (await query("select effects from deliveries where position = $1", [last.position])).rows[0];
    if (prior && Array.isArray(prior.effects)) return prior.effects;
    const plan = changes(want.orgs, await recorded(query));
    for (const org of plan.remove) await query("update runners set state = 'removed', changed_at = now() where org = $1", [org]);
    for (const org of plan.request) await query("insert into runners (org, state, requested_at) values ($1, 'requested', now()) on conflict (org) do update set state = 'requested', requested_at = now(), changed_at = now()", [org]);
    // Keyed to the event that caused it, so a re-run of the batch asks for the same registrations.
    const effects = plan.request.map((org) => ({ position: last.position, kind: "call", connection: GITHUB, tool: TOOL, args: { org, ...(want.group ? { runner_group: want.group } : {}) } }));
    await query("insert into deliveries (position, effects) values ($1, $2)", [last.position, JSON.stringify(effects)]);
    return effects;
  });
}

export default defineModule({
  tools: {
    ci: {
      ci_runners: async (_input, ctx) => {
        const want = await desired(ctx);
        return { slots: want.slots, group: want.group || null, orgs: await recorded(ctx.db.query) };
      },
    },
  },
  ops: {
    subscriber: (rest, input, ctx) => {
      if (rest !== "ci.sync") throw new Error(`ci has no subscriber ${rest}`);
      return sync(input, ctx);
    },
  },
});
