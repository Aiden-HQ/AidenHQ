// Loads the real Aria module beside stand-ins for the modules it names (google, board and the chief of staff), whose own
// ports land in their phases: each stand-in declares only what Aria's manifest reaches. Settings read the loaded modules'
// declarations, as the registry's settings port will.
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ModuleHost } from "../../../src/modhost/index.ts";
import type { ModuleFacts, SettingsPorts } from "../../../src/settings/index.ts";
import type { ReviewHook } from "../../../src/writes/index.ts";
import { hostWorld, type HostWorld } from "../../../test/modhost-world.ts";

const here = new URL("..", import.meta.url).pathname;

const READS = ["calendar_list_events", "calendar_search_events", "calendar_get_event", "calendar_find_occurrence", "calendar_find_times", "calendar_free_busy", "calendar_check_times", "drive_list_recent_files", "drive_list_meeting_documents", "drive_search_files", "drive_read_file", "gmail_search", "gmail_read_thread", "docs_read"];
const WRITES = ["gmail_draft", "gmail_send", "calendar_create_event", "calendar_update_event", "calendar_delete_event", "calendar_respond"];

// A calendar with one free hour: find_times offers it, create_event books it and answers what it booked.
const GOOGLE_MAIN = `export const booked = [];
const FREE = { start: "2026-12-08T15:00:00+04:00", end: "2026-12-08T15:30:00+04:00", timezone: "Asia/Dubai" };
const read = () => ({ events: [] });
export default { tools: { google_workspace: {
  ${READS.filter((t) => t !== "calendar_find_times").map((t) => `${t}: read,`).join(" ")}
  calendar_find_times: () => ({ slots: [FREE] }),
  calendar_create_event: (a) => ({ id: "evt-1", status: "confirmed", ...a }),
  gmail_send: (a) => ({ id: "msg-1", sent: a }),
  ${WRITES.filter((t) => t !== "calendar_create_event" && t !== "gmail_send").map((t) => `${t}: (a) => ({ ok: a }),`).join(" ")}
} } };`;

const STUBS: Record<string, { manifest: string; skills?: string[]; main?: string; agent?: string }> = {
  google: {
    manifest: `connections:
  google_workspace:
    transport: { kind: worker }
    tools: { read: [${READS.join(", ")}], write: [], destructive: [${WRITES.join(", ")}] }
    sends:
      calendar_create_event: { signs: description }
      calendar_update_event: { signs: description }
      calendar_delete_event: { none: "cancelling sends Google's standard notice" }
      calendar_respond: { none: "an invite answer carries no text" }
      gmail_draft: { none: "a draft reaches no one" }
      gmail_send: { signs: body }
worker: { entry: src/main.ts }`,
    main: GOOGLE_MAIN,
    skills: ["calendar-changes", "gmail-writes"],
  },
  board: { manifest: "" },
  "chief-of-staff": { manifest: `agents:\n  chief-of-staff: { name: Aiden }`, agent: "chief-of-staff" },
};

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-aria-"));
  cpSync(here, join(dir, "aria"), { recursive: true, filter: (p) => !p.includes("/test") });
  for (const [name, s] of Object.entries(STUBS)) {
    mkdirSync(join(dir, name, "src"), { recursive: true });
    writeFileSync(join(dir, name, "manifest.yaml"), `protocol: 2\nname: ${name}\ntitle: ${name}\ndescription: A stand-in for the ${name} module.\n${s.manifest}\n`);
    if (s.main) writeFileSync(join(dir, name, "src", "main.ts"), s.main);
    if (s.agent) {
      mkdirSync(join(dir, name, "agents", s.agent), { recursive: true });
      writeFileSync(join(dir, name, "agents", s.agent, "AGENTS.md"), "A stand-in agent.\n");
    }
    for (const skill of s.skills ?? []) {
      mkdirSync(join(dir, name, "skills", skill), { recursive: true });
      writeFileSync(join(dir, name, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: A stand-in skill.\n---\nStand-in.\n`);
    }
  }
  return dir;
}

// Each loaded module's settings facts, from its manifest.
function factsOf(host: ModuleHost): ModuleFacts[] {
  return [...host.registry.modules.values()].map((m) => ({
    name: m.name,
    tier: m.tier,
    requires: m.manifest.requires ?? [],
    settings: m.manifest.settings ?? {},
    writeTools: Object.entries(m.manifest.connections ?? {}).flatMap(([c, d]) => [...d.tools.write, ...(d.tools.destructive ?? [])].map((t) => `${c}.${t}`)),
    safeguard: false,
    foreign: false,
    validates: m.name === "aria",
    secrets: {},
  }));
}

export async function ariaWorld(o: { review?: ReviewHook } = {}): Promise<HostWorld> {
  let host: ModuleHost | undefined;
  const ports: SettingsPorts = {
    modules: () => (host ? factsOf(host) : []),
    ceilingOf: async (_tx, _ws, _agent, tools) => tools,
    validate: async (_ws, module, input) => {
      const r = await host?.workers.invoke(module, "hook:validate", input, 10_000);
      if (!r || !("ok" in r)) throw new Error(`validate failed: ${r?.why ?? "no host"}`);
      // as: the hook answers in this shape (Aria's `validate`); the settings service reads only ok and errors.
      return r.value as { ok: true } | { ok: false; errors: { field: string; message: string }[] };
    },
  };
  const h = await hostWorld({ dirs: { official: root() }, livenessMs: 5_000, ports, review: o.review ?? (async () => ({ decision: "approve", reason: "test" })) });
  host = h.host;
  const refused = h.host.registry.refused;
  if (refused.size || !h.host.registry.modules.has("aria")) throw new Error(`aria did not load: ${JSON.stringify([...refused])}`);
  // Phase 5 registers the page namespace with its frame route; the page is called the way it will call it.
  h.host.registerOpNamespace("page", z.string().min(1));
  return h;
}
