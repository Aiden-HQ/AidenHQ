import { z } from "zod";
import { inputSchema } from "../kinds/index.ts";
import { CORE_DECLS, type CoreDecl } from "./core.ts";
import type { ToolRow } from "./upsert.ts";

export { upsertToolRows, type ToolRow } from "./upsert.ts";

// The rows of the tools the loop serves itself (`core.tools`), below the loop so a core that only writes them at start
// never loads the loop: the granted core tools (connection `core`) and the web tools (connection `web`). The loop adds
// each one's handler.

export { ADVISOR_BRIEF_MIN, ADVISOR_CALLS, CORE_DECLS, isCoreTool, LIST_LIMIT_MAX, Questions, READ_CHUNK, type CoreDecl, type CoreToolName } from "./core.ts";

/** The granted local core tools' rows (written at each start), so a module grants them like any connection's tools. */
export function localToolRows(): ToolRow[] {
  const decls: Record<string, CoreDecl> = CORE_DECLS;
  return Object.entries(decls).filter(([, t]) => t.granted).map(([n, t]) => ({ connection: "core", tool: n, access: t.access, needsOwner: false, description: t.text, schema: inputSchema(t.schema), fenced: t.fenced, review: "none", ...(t.outside ? { outside: t.outside } : {}) }));
}
/** The core tools only an offer grants: a broad `core: read` or `core: write` leaves them out. */
const DECLS: Record<string, CoreDecl> = CORE_DECLS;
export const OFFER_ONLY: readonly string[] = Object.entries(DECLS).filter(([, t]) => t.offered).map(([n]) => n);

/** What a repeat's runs may use of the core's own tools (`createRepeat`): each ungranted read, and, where the owner's words ask for it, an
 * ungranted write. A granted one (settings, repeats, the fleet) is never a repeat's, nor is telling the owner: its result does that. */
const plain = (access: CoreDecl["access"]) => Object.entries(DECLS).filter(([n, t]) => t.access === access && !t.granted && n !== "notify").map(([n]) => `core.${n}`);
export const REPEAT_CORE = { reads: plain("read"), writes: plain("write") };

export const WEB = "web";
export const WEB_TOOLS = {
  search: {
    text: "Search the public web: the answer, with the link to each page it cites. Put only public words in the query: never quotes, message text, internal details or contact details.",
    schema: z.object({ query: z.string().min(1).max(1_000) }),
  },
  fetch: {
    text: "Read one public web page (http or https) as text, in parts of 12,000 characters: pass the `from` the last part names for the next. A read-only view, so sign-ins, forms and clicking need a computer. Never put private content in the URL.",
    // `from`: where the next part of a long page starts, as the last part said.
    schema: z.object({ url: z.string().url().max(2_000), from: z.number().int().min(0).optional() }),
  },
} as const;
export type WebTool = keyof typeof WEB_TOOLS;
export const isWebTool = (n: string): n is WebTool => Object.hasOwn(WEB_TOOLS, n);

/** The web tools' rows for every workspace (written at each start), so a default grant or a recipe names them like any connection's. */
export function webToolRows(): ToolRow[] {
  // Both fetch arbitrary addresses (egress), and a research offer may use them, released into its conversation.
  return Object.entries(WEB_TOOLS).map(([n, t]) => ({ connection: WEB, tool: n, access: "read", needsOwner: false, description: t.text, schema: inputSchema(t.schema), fenced: true, review: "none", egress: true, outside: { version: 1, max: "team", credential: "service", release: "conversation", consequential: false, transitions: [], args: { type: "object" }, releases: "What the public web says, with its links.", result: { type: "string" } } }));
}
