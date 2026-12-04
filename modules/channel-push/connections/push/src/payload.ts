// One owner message as a web-push payload (the board's service worker shows it, /sw.js). Always visible to the person (Safari
// drops a subscription that gets silent pushes): `silent` only mutes the sound. The encrypted payload may not pass 3,993
// bytes of JSON: a card whose sentence doesn't fit intact goes link-only, with no buttons and no tokens, never truncated beside Approve.
import { createHash } from "node:crypto";
import type { Tokens } from "./store.js";

export type Message = { kind: string; text: string; head?: { agent: string; task: string; issue: string }; actions?: string[]; asks?: boolean;
  card?: { id: string; identifier: string; sentence: string; url: string }; inert?: string[] };
export type Payload = {
  title: string; body: string; url: string; tag: string; silent: boolean;
  actions?: { action: "approve" | "reject"; title: string }[]; tokens?: Tokens;
};

export const MAX_BYTES = 3993;
const SILENT = new Set(["done", "fyi", "digest", "owner", "report"]);
const TITLES: Record<string, string> = { alert: "Needs you now", decision: "Needs you", done: "Done", fyi: "FYI", digest: "Digest", owner: "Digest" };
const size = (p: Payload) => Buffer.byteLength(JSON.stringify(p), "utf8");
// A card's sentence is never run through this: it sits beside the buttons that act on exactly what it names.
const plain = (s: string) => s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => { const a = Array.from(s); return a.length > n ? `${a.slice(0, n - 1).join("")}…` : s; };

// A generic write's sentence names only the tool, so its arguments must show beside Approve.
export type Details = { requestedBy?: string; target?: string; changes?: string; reads?: string; cost?: string; details?: string };
const cardBody = (sentence: string, d?: Details) => [sentence, d?.requestedBy && `From: ${d.requestedBy}`, d?.target && `Target: ${d.target}`, d?.changes && `Changes: ${d.changes}`, d?.reads && `Reads: ${d.reads}`, d?.cost && `Cost: ${d.cost}`, d?.details].filter(Boolean).join("\n");

export function build(m: Message, tokens?: Tokens, d?: Details): Payload | null {
  const silent = SILENT.has(m.kind);
  if (m.card) {
    const url = `/#/approvals/${m.card.id}`;
    const base = { url, tag: `card:${m.card.id}`, silent };
    const full: Payload = { title: `${m.card.identifier}: approval needed`, body: cardBody(m.card.sentence, d), ...base,
      ...(tokens ? { actions: [{ action: "approve", title: "Approve" }, { action: "reject", title: "Reject" }], tokens } : {}) };
    if (size(full) <= MAX_BYTES) return full;
    return { title: "A request needs you", body: "Open it to read and decide.", ...base };
  }
  const text = plain(m.text);
  if (!text) return null;
  return {
    title: clip(m.head ? `${m.head.agent} · ${m.head.task}` : (TITLES[m.kind] ?? "Aiden"), 80),
    body: clip(text, 300),
    url: m.head ? `/#/t/${m.head.task}` : "/#/",
    tag: `msg:${createHash("sha256").update(`${m.kind}\n${m.head?.task ?? ""}\n${m.text}`).digest("hex").slice(0, 16)}`,
    silent,
  };
}
