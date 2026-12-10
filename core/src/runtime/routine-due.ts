import type { OnlyIf } from "@aidenhq/core-sdk";
import { z } from "zod";
import { isMap, type AgentId, type WorkspaceId } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";
import { fleetDue, type WorkDeps } from "../work/index.ts";
import { consumerGate } from "./routing.ts";

const empty = (v: unknown): boolean => (Array.isArray(v) ? v.length === 0 : v === 0 || v === false);
const present = (v: unknown): boolean => Array.isArray(v) || typeof v === "number" || typeof v === "boolean";

/**
 * A routine's pre-check (`only_if: { tool, nonempty }`): the named read tool, called with no arguments as the routine's own agent
 * through its grants. Nothing is due only when the tool answered and every listed key is present and empty; a refusal, a failure
 * or an answer of another shape reports work, so a broken check never silences a routine.
 */
export function routineDue(host: ModuleHost, store: Store, ws: WorkspaceId): NonNullable<WorkDeps["due"]> {
  return async (agent: AgentId, check: Exclude<OnlyIf, "open_work">) => {
    const row = z.object({ key: z.string(), module: z.string() }).safeParse((await store.pool.query("select key, module from core.agents where workspace_id = $1 and id = $2", [ws, agent])).rows[0]);
    const [connection = "", tool = ""] = check.tool.split(".");
    if (!row.success) return true;
    // `core.fleet_due` is the core's own pre-check (the fleet's routines ask it of the core's rows), not a module's tool.
    let body: unknown;
    if (connection === "core" && tool === "fleet_due") body = await store.tx((tx) => fleetDue(tx, ws, new Date(), { gate: consumerGate(host) }));
    else {
      const r = await host.readAs({ module: row.data.module, agent: row.data.key }, { connection, tool, args: {} }, "external");
      if (r.kind !== "ok") return true;
      body = typeof r.result === "string" ? JSON.parse(r.result) : r.result;
    }
    if (!isMap(body) || !check.nonempty.every((k) => present(body[k]))) return true;
    return !check.nonempty.every((k) => empty(body[k]));
  };
}
