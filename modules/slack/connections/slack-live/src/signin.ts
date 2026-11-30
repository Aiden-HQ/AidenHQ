// The owner's Slack sign-in, kept by slack-mcp (src/relay.ts): whose it is, and the gap sync's reads as the owner. The token never comes here; this service presents its own key (slack_relay_key).
import type { Workspaces } from "./sources.js";

export function ownerReader(base: string, key: string, fetchFn: typeof fetch = fetch) {
  return async (): Promise<{ user_id: string | null } | null> => {
    const res = await fetchFn(`${base}/internal/owner`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (res.status === 409) return null;
    if (!res.ok) throw new Error(`slack-mcp owner: ${res.status}`);
    const r = (await res.json()) as { user_id?: unknown };
    return { user_id: typeof r.user_id === "string" ? r.user_id : null };
  };
}
export type OwnerReader = ReturnType<typeof ownerReader>;

export function workspacesReader(base: string, key: string, fetchFn: typeof fetch = fetch) {
  return async (): Promise<Workspaces> => {
    const res = await fetchFn(`${base}/internal/workspaces`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`slack-mcp workspaces: ${res.status}`);
    const r = (await res.json()) as Partial<Workspaces>;
    return { primary: r.primary ?? null, bot: r.bot ?? null, workspaces: Array.isArray(r.workspaces) ? r.workspaces : [], removed: Array.isArray(r.removed) ? r.removed : [] };
  };
}

export function relayNotice(base: string, key: string, fetchFn: typeof fetch = fetch) {
  return async (path: string, team: string): Promise<Record<string, unknown>> => {
    const res = await fetchFn(`${base}${path}?${new URLSearchParams({ team })}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`slack-mcp ${path}: ${res.status}`);
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };
}
