// Loads the real Intake module beside stand-ins for the modules it names (slack, google, board, the chief of staff,
// primer and tasks), whose own ports land in their phases: each stand-in declares only what Intake's manifest reaches.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const STUBS: Record<string, { manifest: string; skills?: string[]; main?: string; agent?: string; agents?: string[]; files?: Record<string, string> }> = {
  // A Slack stand-in with a pushed source: its message table is Intake's (kept with bulk ingest off), its reaction
  // table nobody's (not written with bulk off); every item announces its event either way.
  slack: {
    manifest: `connections:
  slack:
    transport: { kind: worker }
    attests: true
    tools: { read: [slack_history], write: [slack_react] }
    sends: { slack_react: { none: "adds a reaction to a message" } }
sources:
  slack: { connection: slack, reads: [slack_history], summon: { react: slack_react } }
worker: { entry: src/main.ts }`,
    main: `const decl = {
  name: "slack",
  tables: [
    { name: "message", key: ["channel_id", "ts"], cols: { channel_id: "text", ts: "text", text: "text" }, requiredBy: ["intake"] },
    { name: "reaction", key: ["channel_id", "ts"], cols: { channel_id: "text", ts: "text" }, requiredBy: ["nobody"] },
  ],
  cursor: "time",
  historyDays: 0,
  everyMs: 60000,
};
const webhook = (input) => {
  const p = input.envelope.payload;
  const at = new Date().toISOString();
  const event = { id: p.channel + ":" + p.ts, kind: p.table === "reaction" ? "reaction_added" : "message", resource: p.channel, author: p.user, text: p.text };
  if (p.table === "reaction") event.id = p.channel + ":" + p.ts + ":reaction_added:1";
  const row = p.table === "reaction" ? { channel_id: p.channel, ts: p.ts } : { channel_id: p.channel, ts: p.ts, text: p.text };
  return { account: p.account, scope: p.channel, items: [{ at, table: p.table ?? "message", row, events: [event] }] };
};
export default {
  tools: { slack: { slack_history: () => [], slack_react: () => ({ ok: true }) } },
  ops: {
    source: (rest, input) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      if (op === "decl") return { decl, listen: false };
      if (op === "scopes") return [];
      if (op === "webhook") return webhook(input);
      // The summoned teammate's chat is excluded here, so every summons is released.
      if (op === "summon_check") return "excluded";
      throw new Error("no op " + op);
    },
  },
};`,
  },
  google: {
    manifest: `connections:
  google_workspace:
    transport: { kind: worker }
    tools: { read: [gmail_search, gmail_read_thread], write: [], destructive: [gmail_label], review: { gmail_label: none } }
    sends: { gmail_label: { none: "changes a label on the owner's own mail" } }
worker: { entry: src/main.ts }
points:
  labels: { schema: schemas/labels.json }`,
    files: { "schemas/labels.json": JSON.stringify({ type: "object", required: ["name"], properties: { id: { type: "string" }, name: { type: "string" } } }) },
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
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    if (s.main) writeFileSync(join(dir, name, "src", "main.ts"), s.main);
    for (const [f, c] of Object.entries(s.files ?? {})) {
      mkdirSync(join(dir, name, dirname(f)), { recursive: true });
      writeFileSync(join(dir, name, f), c);
    }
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

export async function intakeWorld(o: { restart?: { db: HostWorld["db"]; ws: HostWorld["ws"]; ownerId: HostWorld["ownerId"]; dir: string } } = {}): Promise<HostWorld & { dir: string }> {
  const dir = o.restart?.dir ?? root();
  const h = await hostWorld({ dirs: { official: dir }, livenessMs: 5_000, ...(o.restart ? { restart: { db: o.restart.db, ws: o.restart.ws, ownerId: o.restart.ownerId } } : {}) });
  const refused = h.host.registry.refused.get("intake");
  if (refused || h.host.registry.refused.size || !h.host.registry.modules.has("intake")) throw new Error(`intake did not load: ${refused ?? "absent"}; ${JSON.stringify([...h.host.registry.refused])}`);
  return { ...h, dir };
}

/** Intake's own rows, read as the owner of the database. */
export const rows = async (h: HostWorld, sql: string, params: unknown[] = []) => (await h.db.owner.pool.query(sql.replaceAll("intake.", "mod_intake."), params)).rows;
