import { z } from "zod";
import { inputSchema } from "../kinds/index.ts";
import type { Tx } from "../store/index.ts";
import { CORE_DECLS, type CoreDecl } from "./core.ts";

// The rows of the tools the loop serves itself (`core.tools`), below the loop so a core that only writes them at start
// never loads the loop: the granted core tools (connection `core`) and the web tools (connection `web`). The loop adds
// each one's handler.

export { ADVISOR_BRIEF_MIN, ADVISOR_CALLS, CORE_DECLS, isCoreTool, LIST_LIMIT_MAX, Num, Questions, READ_CHUNK, type CoreDecl, type CoreToolName } from "./core.ts";

/**
 * The legacy tools (the paperclip_tasks, fleet_steward and ops_mcp connections) as the core tools that do their job now. Old task
 * text, comments and memory still name them, so a run searching for one (`core__tool_find`) is pointed at its successor instead
 * of finding nothing. Keys are the bare legacy name; values are core tool names (a test checks each is a real core tool).
 * Names the core serves under their own name (task_get, task_comment, fleet_status...) are not here; a legacy tool with no
 * successor is not either.
 */
export const LEGACY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  task_comments: ["task_get"],
  task_current: ["task_get"],
  task_team: ["team"],
  task_finish: ["task_close"],
  task_cancel: ["task_close"],
  task_delegate: ["task_create", "task_assign"],
  task_route: ["task_assign"],
  task_wait: ["task_block", "remind_at", "ask"],
  wake_at: ["remind_at"],
  notify_owner: ["notify"],
  fleet_detector: ["fleet_status"],
  fleet_generation_status: ["fleet_status"],
  coach_evidence: ["fleet_status"],
};

/** Writes the granted local core tools' rows (idempotent, at each start), so a module grants them like any connection's tools. */
export async function installLocalTools(tx: Tx): Promise<void> {
  const decls: Record<string, CoreDecl> = CORE_DECLS;
  for (const [n, t] of Object.entries(decls)) {
    if (!t.granted) continue;
    await tx.query(
      `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review)
       select w.id, 'core', $1, $2, false, $3, $4, $5, 'none' from core.workspaces w
       on conflict (workspace_id, connection, tool) do update set access = excluded.access, description = excluded.description, input_schema = excluded.input_schema, fenced = excluded.fenced, review = 'none'`,
      [n, t.access, t.text, JSON.stringify(inputSchema(t.schema)), t.fenced],
    );
  }
}

export const WEB = "web";
export const WEB_TOOLS = {
  search: {
    text: "Search the public web: the answer, with the link to each page it cites. Put only public words in the query, never private content.",
    schema: z.object({ query: z.string().min(1).max(1_000) }),
  },
  fetch: {
    text: "Read one public web page (http or https) as text, in parts of 12,000 characters: pass the `from` the last part names for the next.",
    // `from`: where the next part of a long page starts, as the last part said.
    schema: z.object({ url: z.string().url().max(2_000), from: z.number().int().min(0).optional() }),
  },
} as const;
export type WebTool = keyof typeof WEB_TOOLS;
export const isWebTool = (n: string): n is WebTool => Object.hasOwn(WEB_TOOLS, n);

/** Writes the web tools' rows for every workspace (idempotent, at each start), so a default grant or a recipe names them like any connection's. */
export async function installWebTools(tx: Tx): Promise<void> {
  for (const [n, t] of Object.entries(WEB_TOOLS)) {
    await tx.query(
      `insert into core.tools (workspace_id, connection, tool, access, needs_owner, description, input_schema, fenced, review)
       select w.id, $1, $2, 'read', false, $3, $4, true, 'none' from core.workspaces w
       on conflict (workspace_id, connection, tool) do update set access = excluded.access, description = excluded.description, input_schema = excluded.input_schema, fenced = excluded.fenced, review = 'none'`,
      [WEB, n, t.text, JSON.stringify(inputSchema(t.schema))],
    );
  }
}
