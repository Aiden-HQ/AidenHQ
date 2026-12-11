// Loads the real Open Loops module beside the real tasks module and stand-ins for the modules it names: a Slack that reads a
// thread and saves drafts (and contributes its `open-loops.chase?` entry) and the chief of staff.
import type { AttemptBody } from "../../../src/work/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleWorld, type Stub } from "../../../test/module-world.ts";

const SLACK_TOOLS = ["slack_search_public_and_private", "slack_search_public", "slack_read_thread", "slack_read_channel", "slack_read_user_profile", "slack_search_users"];
export const STUBS: Record<string, Stub> = {
  slack: {
    manifest: `connections:
  slack:
    transport: { kind: worker }
    tools: { read: [${SLACK_TOOLS.join(", ")}], write: [slack_send_message_draft] }
    sends: { slack_send_message_draft: { none: "saves a draft the owner sends" } }
worker: { entry: src/main.ts }
contributes:
  open-loops.chase?:
    - { id: slack, connection: slack, prefix: slack, conv: "{resource}:{thread}", read: { tool: slack_read_thread, args: { channel_id: "{resource_id}", message_ts: "{thread}" } }, draft: slack_send_message_draft }`,
    main: `export default { tools: { slack: {
${SLACK_TOOLS.map((t) => (t === "slack_read_thread" ? `  slack_read_thread: (a) => {
    if (a.message_ts === undefined) throw new Error("message_ts: Invalid input: expected string, received undefined");
    if (a.channel_id === "CFAIL") throw new Error("channel_not_found");
    return "Sam: sending the quote tomorrow (" + a.channel_id + ":" + a.message_ts + ")";
  }` : `  ${t}: () => ({})`)).join(",\n")},
  slack_send_message_draft: (a) => ({ draft: "d1", text: a.text }),
} } };`,
  },
  "chief-of-staff": CHIEF_OF_STAFF,
};

export async function loopsWorld(): Promise<HostWorld> {
  const h = await moduleWorld({ module: "open-loops", stubs: STUBS, real: ["tasks"] });
  // The module's own tasks run from the first tick, so the agent's body is installed once, here, and tests swap what it runs.
  const agent = String((await h.q("select id from core.agents where workspace_id = $1 and key = 'open-loops'", [h.ws]))[0]?.id);
  h.bodies.set(agent, async (a) => (await script.get(h)?.(a)) ?? {});
  return h;
}

const script = new WeakMap<HostWorld, AttemptBody>();
export const scriptLoops = (h: HostWorld, body: AttemptBody) => void script.set(h, body);

/** Open Loops' own rows, read as the owner of the database. */
export const rows = async (h: HostWorld, sql: string, params: unknown[] = []) => (await h.db.owner.pool.query(sql, params)).rows;
