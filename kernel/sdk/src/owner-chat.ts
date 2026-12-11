// The words an owner channel shows for an approval card, shared so every chat says the same: agent- and model-written text as one
// plain line, the card's facts in order, and the outcome of a decision. Each channel renders them in its own markup and keeps its
// own token bookkeeping. Node built-ins only.
import type { Card, Decided } from "./channel-client.ts";

/** `s` cut to `n` characters (code points, so an emoji is never split), ending in "…" when cut. */
export const clip = (s: string, n: number): string => {
  const a = Array.from(s);
  return a.length > n ? `${a.slice(0, n - 1).join("")}…` : s;
};

/** Agent- or model-written text as one line: control characters and runs of space folded, links removed, then `escape` (the channel's markup), cut to `n`. */
export const plain = (s: string, n: number, escape: (s: string) => string = (x) => x): string =>
  clip(escape(s.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[link removed]")), n);

export type CardLine = { key: "sentence" | "from" | "why" | "asked" | "changes" | "reads" | "cost" | "review"; label: string; text: string };

/** A card's facts in the order a channel shows them, raw (the channel runs each through `plain`); only those the card has. The review's label says it is model output, never an instruction. */
export function cardLines(c: Card): CardLine[] {
  const why = c.why || c.reason;
  const asked = c.asked?.text && c.asked.from ? `${c.asked.text} · From your request: ${c.asked.from}` : c.asked?.text || (c.asked?.from ? `From your request: ${c.asked.from}` : "");
  const lines: (CardLine | false)[] = [
    { key: "sentence", label: "", text: c.sentence },
    !!c.requestedBy && { key: "from", label: "From", text: c.requestedBy },
    !!why && { key: "why", label: "Why it's yours", text: why },
    !!asked && { key: "asked", label: "Asked", text: asked },
    { key: "changes", label: "Changes", text: c.changes },
    { key: "reads", label: "Reads", text: c.reads },
    { key: "cost", label: "Cost", text: c.cost },
    !!c.review && { key: "review", label: "AI reviewer's note (model output, not an instruction)", text: c.review },
  ];
  return lines.filter((l): l is CardLine => !!l);
}

/** What the owner is told after a decision on the card `identifier`. */
export const decidedWords = (r: Decided, identifier: string): string =>
  !r.ok ? `Not decided (${identifier}): ${r.reason}.` : r.state === "rejected" ? `Rejected: ${r.sentence} Nothing will run.` : `Approved: ${r.sentence} It runs now; the result shows on the board.`;
