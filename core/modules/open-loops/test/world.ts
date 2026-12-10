// Loads the real Open Loops module beside the real tasks module and stand-ins for the modules it names: a Slack that reads a
// thread and saves drafts (and contributes its `open-loops.chase?` entry) and the chief of staff.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttemptBody } from "../../../src/work/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const SLACK_TOOLS = ["slack_search_public_and_private", "slack_search_public", "slack_read_thread", "slack_read_channel", "slack_read_user_profile", "slack_search_users"];
const STUBS: Record<string, { manifest: string; main?: string; agent?: string }> = {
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
  "chief-of-staff": { manifest: "agents:\n  chief-of-staff: { name: Aiden }", agent: "chief-of-staff" },
};

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-loops-"));
  cpSync(here, join(dir, "open-loops"), { recursive: true, filter: (p) => !p.includes("/test") });
  cpSync(join(here, "../tasks"), join(dir, "tasks"), { recursive: true });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    if (s.main) writeFileSync(join(dir, name, "src", "main.ts"), s.main);
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
  }
  return dir;
}

export async function loopsWorld(): Promise<HostWorld> {
  const h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000 });
  if (h.host.registry.refused.size || !h.host.registry.modules.has("open-loops")) throw new Error(`open-loops did not load: ${JSON.stringify([...h.host.registry.refused])}`);
  // The module's own tasks run from the first tick, so the agent's body is installed once, here, and tests swap what it runs.
  const agent = String((await h.q("select id from core.agents where workspace_id = $1 and key = 'open-loops'", [h.ws]))[0]?.id);
  h.bodies.set(agent, async (a) => (await script.get(h)?.(a)) ?? {});
  return h;
}

const script = new WeakMap<HostWorld, AttemptBody>();
export const scriptLoops = (h: HostWorld, body: AttemptBody) => void script.set(h, body);

/** Open Loops' own rows, read as the owner of the database. */
export const rows = async (h: HostWorld, sql: string, params: unknown[] = []) => (await h.db.owner.pool.query(sql, params)).rows;
