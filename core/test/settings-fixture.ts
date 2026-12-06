import type { AgentId } from "../src/kinds/index.ts";
import { installCoreTools, type ModuleFacts, type SettingsPorts, type UpdaterClient } from "../src/settings/index.ts";
import type { Executor, ReviewHook, SendGate } from "../src/writes/index.ts";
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
 * A running core with a stand-in for phase 3a's registry: modules are `ModuleFacts` the test edits, `core.modules` is
 * created here with the columns the `module` subject uses, ceilings are per agent, and the module's own check is a
 * function the test sets. The core tools are installed.
 */
export async function settingsWorld(o: { modules?: ModuleFacts[]; review?: ReviewHook; executor?: Executor; updater?: UpdaterClient; attempts?: number; gate?: SendGate } = {}) {
  const facts: ModuleFacts[] = [...(o.modules ?? [])];
  const ceilings = new Map<string, Set<string>>();
  const validateCalls: { module: string; input: unknown }[] = [];
  let validator: Validate = async () => ({ ok: true });
  const ports: SettingsPorts = {
    modules: () => facts,
    ceilingOf: async (_tx, _ws, agent, tools) => {
      const c = ceilings.get(agent);
      return c ? tools.filter((t) => c.has(t)) : tools;
    },
    validate: async (ws, module, input) => (validateCalls.push({ module, input }), validator(ws, module, input)),
  };
  const w = await world({ settings: ports, ...(o.review ? { review: o.review } : {}), ...(o.executor ? { executor: o.executor } : {}), ...(o.updater ? { updater: o.updater } : {}), ...(o.attempts ? { attempts: o.attempts } : {}), ...(o.gate ? { gate: o.gate } : {}) });
  await w.db.owner.tx(async (tx) => {
    await tx.query(`create table if not exists core.modules (
      workspace_id uuid not null references core.workspaces, name text not null, tier text not null, version text, digest text,
      state text not null default 'loaded', why text, loaded_at timestamptz default now(), later jsonb,
      enabled boolean not null default false, source jsonb, primary key (workspace_id, name))`);
    await tx.query("grant select, insert, update, delete on core.modules to aidenhq_app");
  });
  await w.core.store.tx((tx) => installCoreTools(tx, w.ws));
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
      await w.q("insert into core.modules (workspace_id, name, tier, digest, state, enabled) values ($1, $2, $3, $4, $5, $6)", [w.ws, m.name, m.tier, "test", "loaded", enabled]);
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
