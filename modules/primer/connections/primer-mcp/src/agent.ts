// The acting agent's attribution for Primer: `Primer-Agent: <key>; label="<name>"`.
// Primer records it on the write's provenance for display only, never authorization.
export interface PrimerAgent {
  key: string;
  name: string;
}

// Primer's rules: the id is [A-Za-z0-9._:-], 1-64; the label drops control/formatting characters, collapses
// whitespace and is capped at 64, and an empty label is refused (so the key is the fallback).
const ID = /[^A-Za-z0-9._:-]/g;
const FORMAT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const HIGH = /[\uD800-\uDBFF]$/;

/** Primer's 64-unit cap, without leaving half of a surrogate pair behind. */
const at64 = (s: string): string => {
  const cut = s.slice(0, 64);
  return HIGH.test(cut) ? cut.slice(0, -1) : cut;
};

function agent(key: unknown, name: unknown): PrimerAgent | undefined {
  const id = typeof key === "string" ? at64(key.replace(ID, "")) : "";
  if (!id) return undefined;
  const label = (typeof name === "string" ? at64(name.replace(FORMAT, "").replace(/\s+/g, " ").trim()).trim() : "") || id;
  return { key: id, name: label };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The agent a kernel caller names (a verified Caller, or a write's requester). */
export const agentOf = (who: unknown): PrimerAgent | undefined =>
  isRecord(who) ? agent(who.key, who.name) : undefined;

/** The agent a planned write carries through the kernel to its execute (the plan's requester, pinned in the args). */
export const agentOfArgs = agentOf;

/** The header value Primer reads: the key, then the display label, escaped as one quoted parameter. The label
 * travels as its UTF-8 bytes (header values are latin1 on the wire) so a non-ASCII agent name reaches Primer as
 * the name it is. */
export function primerAgentHeader(a: PrimerAgent): string {
  const label = Buffer.from(a.name, "utf8").toString("latin1").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `${a.key}; label="${label}"`;
}
