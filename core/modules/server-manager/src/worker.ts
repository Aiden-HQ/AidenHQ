import { defineModule, objectSchema, isMap } from "@aidenhq/core-sdk";
import page from "../page/page.html" with { type: "text" };
import { listProblems, readMachines, savedUsersOfKey } from "../service/src/config.ts";
import { savedList, serverManagerTools } from "./tools.ts";
import { onDue, source } from "./upkeep.ts";

const NAME = { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" };
const FINGERPRINT = { type: "string", pattern: "^SHA256:[A-Za-z0-9+/]{43}$" };
const HASH = { type: "string", pattern: "^[0-9a-f]{64}$" };

const DECLARED = {
  server_manager: {
    server_manager_config: { description: "The servers this module maintains (settings.servers_machines), one entry each, the defaults every entry falls back to, what each field means, and the names of the private keys that are set (never their values). The owner's page may pass `edits.machines`, its whole draft list: a list the module accepts comes back as the one settings change the Board saves (an agent's draft is refused), a refused one with its problems; `edits.discard_refused` is the owner's choice to remove saved entries the module refuses.", input_schema: objectSchema({ edits: { type: "object", properties: { machines: { type: "array", maxItems: 100, items: { type: "object" } }, discard_refused: { type: "boolean" } }, additionalProperties: false } }) },
    server_manager_status: { description: "Each server's last readout: distro, upgradable and security package counts, whether a reboot is needed, disk on / and /boot, when it last checked, and the outcome of its latest maintenance run. Empty until a machine's first check. No key, address or package list.", input_schema: objectSchema({}) },
    server_manager_check: { description: "Checks one server now, over SSH, and changes nothing: distro, upgradable and security counts with the hash of the set each patch mode would install, whether a reboot is needed and its pending id, disk, running services and the host-key fingerprint. Pass { name } for one machine, or nothing for every enabled machine.", input_schema: objectSchema({ name: NAME }) },
    server_manager_due: { description: "What the schedule says to run now: it checks each machine that is due and returns the maintenance runs to ask for (each item's `run` is the exact maintenance_run input) and notes to tell the owner. Nothing due returns an empty list.", input_schema: objectSchema({}) },
    maintenance_run: {
      description: "Runs one maintenance step on one server through fixed steps only, never a command: a patch (mode security installs the security updates, full every upgrade; `hash` is required and names the exact set a check showed, and the run refuses if the host's set moved) or a reboot inside the machine's quiet window (`pending_id` is required and names the pending state a check or patch showed). Every run names the host-key `fingerprint` the check showed. The owner approves a run first only when they chose to (setting server_maintenance_review). Pass `slot` exactly as server_manager_due gave it.",
      input_schema: objectSchema(
        { machine: NAME, action: { enum: ["patch", "reboot"] }, mode: { enum: ["security", "full"] }, hash: HASH, fingerprint: FINGERPRINT, pending_id: HASH, slot: { type: "string", pattern: "^(security|full)\\|\\d{4}-\\d{2}-\\d{2}@\\d{2}:\\d{2}$" } },
        ["machine", "action", "fingerprint"],
      ),
    },
    server_manager_host_key_reset: { description: "The owner's own action: re-pins a machine's changed SSH host key, only when the host presents the fingerprint the owner was shown. A different key is refused.", input_schema: objectSchema({ machine: NAME, fingerprint: FINGERPRINT }, ["machine", "fingerprint"]) },
  },
};

const zoneOk = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export default defineModule({
  tools: { server_manager: serverManagerTools },
  ops: {
    source,
    // `page:server-manager`, the Servers page as an MCP Apps resource (the frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "server-manager") throw new Error(`server-manager has no page ${rest}`);
      return { contents: [{ uri: "ui://server-manager/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    subscriber: (rest, input, ctx) => {
      if (rest !== "server-manager.on_due") throw new Error(`server-manager has no subscriber ${rest}`);
      return onDue(input, ctx);
    },
  },
  hooks: {
    tools: () => DECLARED,
    // The module's own check of its settings before they save: every server entry, and the clock's zone.
    validate: async (input, ctx) => {
      // A clear (one key from the Sign-ins panel, or the whole map) is refused while a saved machine still names a key it would remove: a clear cannot be undone and the machine would stop answering.
      if (isMap(input) && isMap(input.secret) && input.secret.op === "clear") {
        const saved = JSON.stringify(await savedList(ctx));
        const named = typeof input.secret.key === "string" ? [input.secret.key] : readMachines(saved).machines.map((m) => m.key);
        const used = named.flatMap((k) => savedUsersOfKey(saved, k).map((m) => ({ key: k, machine: m })));
        if (used.length) return { ok: false, errors: [{ field: "servers_keys", message: `the key ${used[0]?.key} is still used by ${used[0]?.machine}: change that machine's key first` }] };
      }
      const settings = isMap(input) && isMap(input.settings) ? input.settings : {};
      const errors: { field: string; message: string }[] = [];
      if ("servers_machines" in settings) errors.push(...listProblems(settings.servers_machines));
      const zone = settings.servers_timezone;
      if (zone !== undefined && (typeof zone !== "string" || !zoneOk(zone))) errors.push({ field: "servers_timezone", message: "is an IANA timezone name, like Europe/London or Asia/Dubai" });
      return errors.length ? { ok: false, errors } : { ok: true };
    },
  },
});
