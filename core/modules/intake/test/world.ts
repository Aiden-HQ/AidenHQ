// Loads the real Intake module beside stand-ins for the modules it names (slack, google, board, the chief of staff,
// primer and tasks), whose own ports land in their phases: each stand-in declares only what Intake's manifest reaches.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const STUBS: Record<string, { manifest: string; skills?: string[]; main?: string; agent?: string; agents?: string[] }> = {
  slack: {
    manifest: `connections:
  slack:
    transport: { kind: worker }
    tools: { read: [slack_history] }
worker: { entry: src/main.ts }`,
    main: `export default { tools: { slack: { slack_history: () => [] } } };`,
  },
  google: {
    manifest: `connections:
  google_workspace:
    transport: { kind: worker }
    tools: { read: [gmail_search, gmail_read_thread], write: [gmail_label] }
    sends: { gmail_label: { none: "changes a label on the owner's own mail" } }
worker: { entry: src/main.ts }`,
    main: `export const labels = [];
export default { tools: { google_workspace: { gmail_search: () => [], gmail_read_thread: () => ({}), gmail_label: (a) => ({ labelled: a }) } } };`,
  },
  board: { manifest: "" },
  crew: {
    manifest: `requires: [slack]
agents:
  engineer:
    name: Engineer
    description: Fixes the apps it owns.
    connections: { slack: read }
  retired-bot:
    name: Retired
    enabled: false
    connections: { slack: read }`,
    agents: ["engineer", "retired-bot"],
  },
  calendar: {
    manifest: `contributes:
  intake.rules?:
    - { id: leave-replies, match: { connection: google_workspace, kind: [calendar_reply] }, action: leave }
  intake.sources?:
    - { id: gmail, connection: google_workspace, prefix: gmail, label: Email, channels: false }
    - { id: slack, connection: slack, prefix: slack, label: Slack }`,
  },
  "chief-of-staff": { manifest: `agents:\n  chief-of-staff: { name: Aiden }`, agent: "chief-of-staff" },
  primer: { manifest: "", skills: ["primer-digest"] },
  tasks: { manifest: "", skills: ["delegate-work", "owner-triage"] },
};

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-intake-"));
  cpSync(here, join(dir, "intake"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    if (s.main) writeFileSync(join(dir, name, "src", "main.ts"), s.main);
    for (const a of [...(s.agent ? [s.agent] : []), ...(s.agents ?? [])]) {
      mkdirSync(join(dir, name, "agents", a), { recursive: true });
      writeFileSync(join(dir, name, "agents", a, "AGENTS.md"), "A stand-in agent.\n");
    }
    for (const skill of s.skills ?? []) {
      mkdirSync(join(dir, name, "skills", skill), { recursive: true });
      writeFileSync(join(dir, name, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: A stand-in skill.\n---\nStand-in.\n`);
    }
  }
  return dir;
}

export async function intakeWorld(): Promise<HostWorld> {
  const h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000 });
  const refused = h.host.registry.refused.get("intake");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("intake")) throw new Error(`intake did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  // Phase 4 registers the subscriber namespace with its dispatcher; the handler is called the way it will call it.
  h.host.registerOpNamespace("subscriber", z.string().min(1));
  return h;
}

/** Intake's own rows, read as the owner of the database. */
export const rows = async (h: HostWorld, sql: string, params: unknown[] = []) => (await h.db.owner.pool.query(sql.replaceAll("intake.", "mod_intake."), params)).rows;
