// The one answer a connection gives when only the owner can fix why a call can't be served: an MCP isError result with structuredContent { error: "needs_owner", need }. The kernel's tool proxy reads it before fencing, records the connection down and decides who hears (the owner in the conversation, or the digest); the agent gets the kernel's fixed words, never this text.
// Import-free; modules import it from npm (@aidenhq/sdk/vendor/needs) at an exact pin.

/** The causes only the owner can fix. A vendor that is down or a rate limit is a plain error, never a need. */
export const OWNER_CAUSES = ["not_connected", "expired", "scope", "sso", "restricted"] as const;
export type Cause = (typeof OWNER_CAUSES)[number];
/** `detail`: one sentence for the owner. `scope`, `org`: what a partial cause is about. `url`: the vendor's own page (sso, restricted). */
export type Need = { cause: Cause; detail: string; scope?: string; org?: string; url?: string; account?: string };

export function needsOwner(need: Need): { isError: true; content: [{ type: "text"; text: string }]; structuredContent: { error: "needs_owner"; need: Need } } {
  return { isError: true, content: [{ type: "text", text: need.detail }], structuredContent: { error: "needs_owner", need } };
}

/** The `_meta` key set on a successful answer its sign-in served: only such an answer clears the connection's down state (a tool that works signed out proves nothing). */
export const SIGNED_IN = "aidenhq/signed_in";

export function signedIn<T extends object>(result: T, account?: string): T {
  const meta = (result as { _meta?: Record<string, unknown> })._meta;
  return { ...result, _meta: { ...(meta && typeof meta === "object" ? meta : {}), [SIGNED_IN]: account || true } };
}

export function servedSignedIn(result: unknown): boolean {
  const r = result as { isError?: unknown; _meta?: Record<string, unknown> } | null | undefined;
  const v = r && typeof r === "object" && r.isError !== true && r._meta && typeof r._meta === "object" ? r._meta[SIGNED_IN] : undefined;
  return v === true || (typeof v === "string" && !!v);
}

/** The need in a tools/call result, if it is one; an unknown cause reads as not_connected. Only known string fields are kept. */
export function readNeed(result: unknown): Need | undefined {
  const r = result as { isError?: unknown; structuredContent?: { error?: unknown; need?: Record<string, unknown> } } | null | undefined;
  if (!r || typeof r !== "object" || r.isError !== true) return undefined;
  const s = r.structuredContent;
  if (!s || typeof s !== "object" || s.error !== "needs_owner" || !s.need || typeof s.need !== "object") return undefined;
  const n = s.need;
  const cause = (OWNER_CAUSES as readonly unknown[]).includes(n.cause) ? (n.cause as Cause) : "not_connected";
  const out: Need = { cause, detail: typeof n.detail === "string" ? n.detail : "" };
  for (const k of ["scope", "org", "url", "account"] as const) if (typeof n[k] === "string") out[k] = n[k] as string;
  return out;
}
