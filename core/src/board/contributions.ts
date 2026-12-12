import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";
import type { FlowChurnPort, TaskLinesPort } from "./ports.ts";
import { Churn } from "./contract.ts";
import { log } from "../kinds/index.ts";

/** What modules contribute to one of the Board's points (`board.reach`, `board.reads`, `board.task_lines`), by contributor then id; `id` narrows to one entry. */
export async function contributed(store: Pick<Store, "pool">, ws: WorkspaceId, point: string, id?: string): Promise<{ contributor: string; id: string; entry: unknown }[]> {
  const { rows } = await store.pool.query(`select contributor, id, entry from core.module_contributions where workspace_id = $1 and point = $2${id === undefined ? "" : " and id = $3"} order by contributor, id`, id === undefined ? [ws, point] : [ws, point, id]);
  return rows.map((r) => ({ contributor: String(r.contributor), id: String(r.id), entry: r.entry }));
}

const TaskLineDecl = z.object({ id: z.string(), label: z.string(), connection: z.string(), tool: z.string() });
// What a task line's read answers: its words and how they read, or null for nothing to say.
const TaskLineAnswer = z.object({ text: z.string().max(500), tone: z.enum(["ok", "bad", "warn"]).optional() }).nullable();

/** Each module's `board.task_lines` read adds a line to a task's detail; one that fails or has nothing to say is left out. */
export function taskLinesPort(store: Store, m: ModuleHost): TaskLinesPort {
  return {
    async lines(ws, task) {
      if (ws !== m.registry.ws) return [];
      const out: Awaited<ReturnType<TaskLinesPort["lines"]>> = [];
      for (const r of await contributed(store, ws, "board.task_lines")) {
        const e = TaskLineDecl.safeParse(r.entry);
        // The read is the contributing module's own, and a read tool of that connection.
        if (!e.success || !m.registry.modules.get(r.contributor)?.manifest.connections?.[e.data.connection]?.tools?.read?.includes(e.data.tool)) continue;
        const got = await m.readOwner({ connection: e.data.connection, tool: e.data.tool, args: { task } }).catch((err: unknown) => ({ kind: "failed" as const, error: String(err) }));
        if (got.kind !== "ok") {
          log("error", "board", `${r.contributor}'s task line ${e.data.id} failed`, got.kind === "failed" ? got.error : got.kind);
          continue;
        }
        const line = TaskLineAnswer.safeParse(got.result);
        if (line.success && line.data) out.push({ id: `${r.contributor}.${e.data.id}`, label: e.data.label, text: line.data.text, ...(line.data.tone ? { tone: line.data.tone } : {}) });
      }
      return out;
    },
  };
}

/** Flow's code churn is the `flow_churn` entry of `board.reads`: its module's read tool answers it. One that fails or answers nothing leaves the section out. */
export function flowChurnPort(store: Store, m: ModuleHost): FlowChurnPort {
  return {
    async churn(ws) {
      if (ws !== m.registry.ws) return null;
      const [r] = await contributed(store, ws, "board.reads", "flow_churn");
      const e = z.object({ connection: z.string(), tool: z.string() }).safeParse(r?.entry);
      // The read is the contributing module's own, and a read tool of that connection.
      if (!r || !e.success || !m.registry.modules.get(r.contributor)?.manifest.connections?.[e.data.connection]?.tools?.read?.includes(e.data.tool)) return null;
      const got = await m.readOwner({ connection: e.data.connection, tool: e.data.tool, args: {} }).catch((err: unknown) => ({ kind: "failed" as const, error: String(err) }));
      if (got.kind !== "ok") {
        log("error", "board", `${r.contributor}'s flow churn read failed`, got.kind === "failed" ? got.error : got.kind);
        return null;
      }
      const churn = Churn.nullable().safeParse(got.result);
      return churn.success ? churn.data : null;
    },
  };
}
