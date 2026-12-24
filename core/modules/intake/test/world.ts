// Loads the real Intake module beside stand-ins for the modules it names (slack, google, board, the chief of staff,
// primer and tasks), whose own ports land in their phases: each stand-in declares only what Intake's manifest reaches.
import type { HostWorld } from "../../../test/modhost-world.ts";
import { CHIEF_OF_STAFF, moduleWorld, type Stub } from "../../../test/module-world.ts";

export const STUBS: Record<string, Stub> = {
  // A Slack stand-in with a pushed source: its message table is Intake's (kept with bulk ingest off), its reaction
  // table nobody's (not written with bulk off); every item announces its event either way.
  slack: {
    manifest: `connections:
  slack:
    transport: { kind: worker }
    attests: true
    tools: { read: [slack_read_channel] }
  slack_user:
    transport: { kind: worker }
    tools: { write: [add_reaction] }
    sends: { add_reaction: { none: "adds a reaction to a message" } }
sources:
  slack: { connection: slack, reads: [slack_read_channel], summon: { react: slack_user.add_reaction } }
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
  const event = { id: p.channel + ":" + p.ts, kind: p.table === "reaction" ? "reaction_added" : "message", resource: p.channel, author: p.user, text: p.text, ...(p.data ? { data: p.data } : {}) };
  if (p.table === "reaction") event.id = p.channel + ":" + p.ts + ":reaction_added:1";
  const row = p.table === "reaction" ? { channel_id: p.channel, ts: p.ts } : { channel_id: p.channel, ts: p.ts, text: p.text };
  return { account: p.account, scope: p.channel, items: [{ at, table: p.table ?? "message", row, events: [event] }] };
};
export default {
  tools: { slack: { slack_read_channel: () => [] }, slack_user: { add_reaction: () => ({ ok: true }) } },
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
    connections: { slack: read }
  google-reader:
    name: Google reader
    description: Reads mail and Drive.
    connections: { google_workspace: read }`,
  },
  calendar: {
    manifest: `contributes:
  intake.rules?:
    - { id: leave-replies, match: { connection: google_workspace, kind: [calendar_reply] }, action: leave }
    - { id: leave-drive-files, match: { connection: google_workspace, kind: [drive_file] }, action: leave }
  intake.sources?:
    - { id: gmail, connection: google_workspace, prefix: gmail, label: Email, channels: false, conv: "{thread}", kind: [message, calendar_reply, label_added, label_removed], clear: { tool: gmail_label, args: { thread_id: "{thread}", remove: [Aiden], account: "{account}" } } }
    - { id: drive, connection: google_workspace, prefix: drive, label: Drive, channels: false, conv: "{thread}", kind: [drive_file] }
    - { id: slack, connection: slack, prefix: slack, label: Slack }`,
  },
  "chief-of-staff": CHIEF_OF_STAFF,
  primer: { manifest: "", skills: ["primer-digest"] },
  tasks: { manifest: "", skills: ["delegate-work", "owner-triage"] },
};

export async function intakeWorld(o: { restart?: { db: HostWorld["db"]; ws: HostWorld["ws"]; ownerId: HostWorld["ownerId"]; dir: string } } = {}): Promise<HostWorld & { dir: string }> {
  const r = o.restart;
  return moduleWorld({ module: "intake", stubs: STUBS, ...(r ? { root: r.dir, restart: { db: r.db, ws: r.ws, ownerId: r.ownerId } } : {}) });
}

/** Intake's own rows, read as the owner of the database. */
export const rows = async (h: HostWorld, sql: string, params: unknown[] = []) => (await h.db.owner.pool.query(sql.replaceAll("intake.", "mod_intake."), params)).rows;
