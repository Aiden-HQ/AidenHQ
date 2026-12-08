import type { UserId, WorkspaceId, AttemptRef } from "../kinds/index.ts";
import { refuse } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { Route, SendGate } from "../writes/index.ts";
import { checkSecret, moduleSave, ownerSave, validateSettings } from "./authority.ts";
import { catalogOf } from "./catalog.ts";
import { gateOf } from "./decide.ts";
import { coreTools } from "./executor.ts";
import type { SettingsPorts } from "./kinds.ts";
import { autonomyIn, limitsIn, loginIn } from "./live.ts";
import { ctxOf, hostStates, read, revisions, save, seedDefault, undo, type Change, type SaveInput, type Via } from "./revisions.ts";

export { reviewWrapper } from "./authority.ts";
export { catalogOf, type Catalog, type ModuleFacts } from "./catalog.ts";
export { CORE_SETTINGS } from "./core-settings.ts";
export { classify, gateOf, numberProblem, SettingDecl, Subject, subjectKey, urlProblem, whenActive, type Autonomy, type Rating } from "./decide.ts";
export { CORE_CONNECTION, installCoreTools } from "./executor.ts";
export { LEGACY_WRITE_TOOLS, legacyWriteKinds } from "./grants.ts";
export { HostConfig, HostResult, startHostApply, type UpdaterClient } from "./host-apply.ts";
export { scheduleProblem, type Organisation, type SettingsPorts } from "./kinds.ts";
export { autonomyIn, moduleScope, phoneDecides, signatureOf, summonsOn, startSettingsView, type LoginPolicy, type SettingsView } from "./live.ts";
export { validZone } from "../schedule/index.ts";
export { HOST_KEYS, seedDefault, type Change, type SaveRefusal, type Via } from "./revisions.ts";

/** No modules loaded and no ceilings: the core alone, until phase 3a's registry is bound. */
export const NO_MODULES: SettingsPorts = { modules: () => [], ceilingOf: async (_tx, _ws, _agent, tools) => tools };

/**
 * Settings bound to a store and the module registry: the owner's saves (which apply at once), undo, reads, the module
 * writer tools' `settings.save`, secret checks, the values that gate money and authority, and the `core` connection's
 * tool ports and executor through which agents change settings.
 */
export function createSettings(store: Store, ports: SettingsPorts, now: () => Date = () => new Date()) {
  const ctx = (ws: WorkspaceId) => ctxOf(ws, ports, now());
  const catalog = (ws: WorkspaceId) => catalogOf(ports.modules(ws)).catalog;
  const core = coreTools(store, ports, now);
  // The claim's recheck for a write the owner did not approve: it runs only while today's autonomy lets it.
  // A save of autonomy takes this lock exclusively as its last step (revisions.ts); a claim reading autonomy shares it,
  // so the claim either commits before that save or waits and reads the new value. Taken after authorize's row locks
  // and needing nothing a waiting save holds, it adds no lock-order cycle.
  const autonomy = async (tx: Tx, ws: WorkspaceId) => {
    await tx.query("select pg_advisory_xact_lock_shared(hashtext('core.autonomy:' || $1))", [ws]);
    return autonomyIn(tx, ws, catalog(ws));
  };
  const gate: SendGate = async (tx, ws, w) => {
    const { rows } = await tx.query("select access from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [ws, w.connection, w.tool]);
    const access = rows[0]?.access === "write" ? "write" : "destructive";
    return gateOf(access, await autonomy(tx, ws)) === "review_then_owner" ? "escalate" : "proceed";
  };
  const route = async (tx: Tx, ws: WorkspaceId, access: "write" | "destructive"): Promise<Route> => gateOf(access, await autonomy(tx, ws));
  return {
    catalog,
    async ownerSave(ws: WorkspaceId, user: UserId, changes: Change[], via: "board" | "mcp" | "page", allowedKeys?: string[]) {
      const bad = await validateSettings(ws, changes, ctx(ws));
      return bad ?? store.tx((tx) => ownerSave(tx, ws, user, changes, via, ctx(ws), allowedKeys));
    },
    // Undo is the owner's: an agent reverts by saving the earlier values, rated like any change.
    undo: (ws: WorkspaceId, revision: string, user: UserId, via: Via = "board") =>
      store.tx(async (tx) => {
        const owner = await tx.query("select 1 from core.users where workspace_id = $1 and id = $2 and role = 'owner' and disabled_at is null", [ws, user]);
        if (!owner.rowCount) return refuse("not_owner", "only the owner undoes a revision");
        return undo(tx, ws, revision, { by: { kind: "user", user }, authority: "owner", via }, ctx(ws));
      }),
    async moduleSave(ws: WorkspaceId, invoke: { module: string; tool: string; ref?: AttemptRef }, changes: Change[]) {
      const bad = await validateSettings(ws, changes, ctx(ws));
      return bad ?? store.tx((tx) => moduleSave(tx, ws, invoke, changes, ctx(ws)));
    },
    // A save whose caller already decided who may make it (an import, a migration); everyone else goes through the above
    // or the `core` tools.
    save: (ws: WorkspaceId, b: SaveInput) => store.tx((tx) => save(tx, ws, b, ctx(ws))),
    // The loader's seed, bound to this install's ports so a repair is a revisioned save like any other.
    seed: (tx: Tx, ws: WorkspaceId, s: Parameters<typeof seedDefault>[2], value: unknown) => seedDefault(tx, ws, s, value, ctx(ws)),
    checkSecret: (ws: WorkspaceId, s: Parameters<typeof checkSecret>[1]) => checkSecret(ws, s, ports),
    // One snapshot, so each value comes with the revision it was saved at.
    read: (ws: WorkspaceId, subjects?: Parameters<typeof read>[2]) =>
      store.tx(async (tx) => (await tx.query("set transaction isolation level repeatable read"), read(tx, ws, subjects, ctx(ws)))),
    revisions: (ws: WorkspaceId, o: { subject?: string; subjects?: string[]; limit: number }) => store.tx((tx) => revisions(tx, ws, o)),
    hostStates: (ws: WorkspaceId, subjects: string[]) => store.tx((tx) => hostStates(tx, ws, subjects)),
    limits: (tx: Tx, ws: WorkspaceId) => limitsIn(tx, ws, catalog(ws)),
    // Autonomy read in a caller's own transaction: a check that gates authority reads the row, never the view. [R:core.settings-revisions]
    autonomy: (tx: Tx, ws: WorkspaceId) => autonomyIn(tx, ws, catalog(ws)),
    // The sign-in policy, read where a session is issued: a committed switch binds the next sign-in.
    login: (tx: Tx, ws: WorkspaceId) => loginIn(tx, ws, catalog(ws)),
    gate,
    route,
    tools: core.ports,
    executor: core.executor,
  };
}
export type Settings = ReturnType<typeof createSettings>;
export { suggestAddress } from "./suggest.ts";
