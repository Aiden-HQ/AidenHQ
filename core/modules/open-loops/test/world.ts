// Loads the real Open Loops module beside the real tasks module and stand-ins for the modules it names: a Slack that reads a
// thread and saves drafts, a Google Workspace that reads threads, saves drafts and deletes them (both contributing their
// `open-loops.chase?` entries), and the chief of staff.
import type { AttemptBody } from "../../../src/work/index.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleWorld, type Stub } from "../../../test/module-world.ts";

const SLACK_TOOLS = ["slack_search_public_and_private", "slack_search_public", "slack_read_thread", "slack_read_channel", "slack_read_user_profile", "slack_search_users"];
const GOOGLE_READ_TOOLS = ["docs_read", "drive_search_files", "drive_read_file", "calendar_list_events", "calendar_get_event", "gmail_search", "gmail_read_thread"];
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
  google: {
    manifest: `connections:
  google_workspace:
    transport: { kind: worker }
    tools: { read: [${GOOGLE_READ_TOOLS.join(", ")}], destructive: [gmail_draft, gmail_draft_delete] }
    sends:
      gmail_draft: { none: "saves a draft the owner sends" }
      gmail_draft_delete: { none: "deletes a draft the owner holds" }
worker: { entry: src/main.ts }
contributes:
  open-loops.chase?:
    - { id: google_workspace, connection: google_workspace, prefix: gmail, conv: "{thread}", read: { tool: gmail_read_thread, args: { thread_id: "{thread}", account: "{account}" } }, draft: gmail_draft, delete: gmail_draft_delete }`,
    main: `export default { tools: { google_workspace: {
${GOOGLE_READ_TOOLS.map((t) => (t === "gmail_read_thread" ? `  gmail_read_thread: (a) => "Sam: sending the quote tomorrow (" + a.thread_id + ")"` : `  ${t}: () => ({})`)).join(",\n")},
  gmail_draft: (a) => ({ id: "d-gmail", text: a.body }),
  gmail_draft_delete: (a) => ({ deleted: a.draft_id }),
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
