// Whether the proxy admits a tool on the endpoint a call came to, asked of the proxy itself so the same rule applies: `/mcp/read` lists only reads (manifest tag and upstream read-only hint), `/mcp` the upstream catalog. A name counts only when the entry comes from the live upstream list: the proxy's stand-ins (listed while the upstream is unreachable) carry no annotations, while every live entry gets the read/write hints.
export type Ask = (path: string, key: string, body: unknown) => Promise<Record<string, any> | undefined>;
export const TOOL_LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };
type Tool = { name?: unknown; annotations?: unknown };
const live = (t: Tool) => Boolean(t.annotations && typeof t.annotations === "object");
const toolsOf = (list: Record<string, any> | undefined): Tool[] | undefined => (Array.isArray(list?.result?.tools) ? (list.result.tools as Tool[]) : undefined);

/** Whether `name` is served on the requested endpoint, and whether that was confirmed. `confirmed: false`: the probe couldn't tell (catalog unreadable, or only stand-ins came back): callers retry rather than claim the tool is refused. `confirmed: true` is a real answer, including "the read rule excludes every tool". */
export async function servedTool(readOnly: boolean, name: string, ask: Ask, keyOf: (readOnly: boolean) => string | undefined): Promise<{ served: boolean; confirmed: boolean }> {
  const key = keyOf(readOnly);
  if (!key) return { served: false, confirmed: false };
  const tools = toolsOf(await ask(readOnly ? "/mcp/read" : "/mcp", key, TOOL_LIST));
  if (!tools) return { served: false, confirmed: false };
  // Cached stand-ins (never annotated) mean the upstream is unreachable. An *empty* read list is ambiguous (unreachable, or Slack offers no read-annotated tool), so the full catalog decides: reachable there means the empty list is a real answer.
  if (!tools.length && readOnly) {
    const serviceKey = keyOf(false);
    const all = toolsOf(serviceKey ? await ask("/mcp", serviceKey, TOOL_LIST) : undefined) ?? [];
    if (!all.some(live)) return { served: false, confirmed: false };
    // The full catalog is live, so ask the read endpoint once more: a first empty list can be its own transient failure.
    const reads = toolsOf(await ask("/mcp/read", key, TOOL_LIST));
    if (reads && !reads.length) return { served: false, confirmed: true };
    if (!reads?.some(live)) return { served: false, confirmed: false };
    return { served: reads.some((t) => String(t?.name ?? "") === name && live(t)), confirmed: true };
  }
  if (!tools.length || !tools.some(live)) return { served: false, confirmed: false };
  return { served: tools.some((t) => String(t?.name ?? "") === name && live(t)), confirmed: true };
}
