import type { AgentId } from "../src/kinds/index.ts";
import { type ModuleFacts, type Organisation, type SettingsPorts, type UpdaterClient } from "../src/settings/index.ts";
import type { Executor, ReviewHook, SendGate } from "../src/writes/index.ts";
import type { FleetHost } from "../src/runtime/index.ts";
import { world } from "./fixture.ts";

type Validate = NonNullable<SettingsPorts["validate"]>;

// A module's facts with nothing declared; tests override what they need.
export const moduleFacts = (name: string, o: Partial<ModuleFacts> = {}): ModuleFacts => ({
  name,
  tier: "official",
  requires: [],
  settings: {},
  writeTools: [],
  safeguard: false,
  foreign: false,
  validates: false,
  secrets: {},
  ...o,
});

/**
 * A running core with a stand-in for the registry's settings view: modules are `ModuleFacts` the test edits (rows in
 * `core.modules`), ceilings are per agent, and the module's own check is a
 * function the test sets. The runtime installed the core tools at start.
 */
export async function settingsWorld(o: { modules?: ModuleFacts[]; review?: ReviewHook; executor?: Executor; updater?: UpdaterClient; hostStartup?: boolean; attempts?: number; gate?: SendGate; ports?: Partial<SettingsPorts>; fleetHost?: FleetHost } = {}) {
  const facts: ModuleFacts[] = [...(o.modules ?? [])];
  const ceilings = new Map<string, Set<string>>();
  const validateCalls: { module: string; input: unknown }[] = [];
  let validator: Validate = async () => ({ ok: true });
  const ports: SettingsPorts = {
    // A fresh list each read: the test edits `facts` in place, and the catalog is built once per list.
    modules: () => [...facts],
    ceilingOf: async (_tx, _ws, agent, tools) => {
      const c = ceilings.get(agent);
      return c ? tools.filter((t) => c.has(t)) : tools;
    },
    validate: async (ws, module, input) => (validateCalls.push({ module, input }), validator(ws, module, input)),
    ...o.ports,
  };
  const w = await world({ settings: ports, ...(o.review ? { review: o.review } : {}), ...(o.executor ? { executor: o.executor } : {}), ...(o.updater ? { updater: o.updater, ...(o.hostStartup ? { hostStartup: true } : {}) } : {}), ...(o.attempts ? { attempts: o.attempts } : {}), ...(o.gate ? { gate: o.gate } : {}), ...(o.fleetHost ? { fleetHost: o.fleetHost } : {}) });
  const s = w.core.settings;
  return {
    ...w,
    s,
    facts,
    ceilings,
    validateCalls,
    setValidator(v: Validate) {
      validator = v;
    },
    async addModule(m: ModuleFacts, enabled = false) {
      facts.push(m);
      await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, $2, $3, 'sha256:test', 'loaded', $4)", [w.ws, m.name, m.tier, enabled]);
    },
    async grantTools(agent: AgentId, connection: string, tools: string[]) {
      for (const t of tools) await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, agent, connection, t]);
    },
    async tool(connection: string, tool: string, access: "read" | "write" | "destructive" = "write") {
      await w.q("insert into core.tools (workspace_id, connection, tool, access) values ($1, $2, $3, $4) on conflict do nothing", [w.ws, connection, tool, access]);
    },
    async value(key: string): Promise<unknown> {
      return (await s.read(w.ws, [{ kind: "setting", key }]))[0]?.value;
    },
    async rev(key: string): Promise<number> {
      return (await w.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = $2", [w.ws, key]))[0]?.rev ?? 0;
    },
  };
}
export type SettingsWorld = Awaited<ReturnType<typeof settingsWorld>>;

const ORGS: Organisation[] = [
  { id: "acme", name: "Acme", domains: [], clients: [{ module: "glean", secret: "glean_client_id", value: "acme-glean" }, { module: "jira", secret: "jira_client_id", value: "acme-jira" }] },
  { id: "beta", name: "Beta", domains: [], clients: [{ module: "glean", secret: "glean_client_id", value: "beta-glean" }] },
];
export const OWN = { glean_client_id: "own-glean", jira_client_id: "own-jira" };

// A vault that behaves as `shareSecrets` does: `set` keeps the owner's value aside once, `unset` puts it back.
export function fakeVault() {
  const values: Record<string, string> = { ...OWN };
  const aside = new Map<string, string>();
  return {
    values,
    share: async (set: { secret: string; value: string }[], unset: { secret: string }[]) => {
      for (const c of set) {
        if (!aside.has(c.secret)) aside.set(c.secret, values[c.secret] ?? "");
        values[c.secret] = c.value;
      }
      for (const c of unset) {
        const a = aside.get(c.secret);
        if (a === undefined) continue;
        values[c.secret] = a;
        aside.delete(c.secret);
      }
      return { ok: true as const };
    },
  };
}


export const orgPorts = (vault: ReturnType<typeof fakeVault>) => ({ organisations: () => ORGS, shareSecrets: (set: { secret: string; value: string }[], unset: { secret: string }[]) => vault.share(set, unset) });
