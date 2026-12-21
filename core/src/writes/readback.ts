import { FENCE_CLOSE, FENCE_OPEN } from "@aidenhq/core-sdk/fence";

// An agent's read-back evidence that an unknown write was delivered ([R:core.delivery-unknown]). The kernel runs no read
// itself: it checks a read the agent's run already made (its journaled result text). One result record must hold the
// quote, carry its own message time at or after the write was made, and sit under the write's target (its thread, else its
// resource). Anything the parser does not recognise fails closed.

/** Whitespace collapsed, so a vendor's line wrapping never decides a match. */
export const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

// A token on its own: not inside a longer run of letters, digits, `.`, `_` or `-`.
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasToken = (text: string, token: string) => new RegExp(`(?<![A-Za-z0-9._-])${escape(token)}(?![A-Za-z0-9._-])`).test(text);

// A record's own message time, under the keys vendors' read results use for it.
const TIME_KEYS = ["ts", "time", "timestamp", "date", "created_at", "createdAt", "created", "sent_at", "sentAt", "internalDate"];

function timeOf(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v !== "string") return undefined;
  if (/^\d+(\.\d+)?$/.test(v)) return timeOf(Number(v));
  if (!/\d{4}/.test(v)) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

/** The journaled text a read's result became: fenced when the tool's output is untrusted. */
function unfenced(text: string): string {
  const open = text.indexOf(FENCE_OPEN);
  const close = text.lastIndexOf(FENCE_CLOSE);
  if (open < 0 || close < 0) return text;
  const body = text.slice(text.indexOf(">\n", open) + 2, close).replace(/\n$/, "");
  return body.replace(/&lt;(\/?untrusted-data)/gi, "<$1");
}

// `ids`: the record's identifier-like values (no whitespace: ids, timestamps, links), where a target may show; prose never names one.
type Rec = { own: string[]; ids: string[]; context: string[]; times: number[] };

// Every object in the result, with its own scalar values, the scalar values of the objects around it (a channel's history
// names its channel once, above its messages) and its own message times.
function records(v: unknown, context: string[], out: Rec[]): void {
  if (Array.isArray(v)) {
    for (const x of v) records(x, context, out);
    return;
  }
  if (v === null || typeof v !== "object") return;
  const own: string[] = [];
  const ids: string[] = [];
  const times: number[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === "string" || typeof x === "number") {
      own.push(String(x));
      if (!/\s/.test(String(x))) ids.push(String(x));
      const t = TIME_KEYS.includes(k) ? timeOf(x) : undefined;
      if (t !== undefined) times.push(t);
    }
  }
  out.push({ own, ids, context, times });
  for (const x of Object.values(v)) if (x !== null && typeof x === "object") records(x, [...context, ...ids], out);
}

/** The thread and resource a write's conversation key names (`connection|account|resource|thread[|entry]`). */
export function targetOf(destination: string | null | undefined): { resource: string; thread: string } | undefined {
  if (!destination) return undefined;
  const parts = destination.split("|");
  return { resource: parts[2] ?? "", thread: parts[3] ?? "" };
}

/** The target tokens a record must carry, or `owner` when the key names nothing an agent can check. */
function tokensOf(t: { resource: string; thread: string }): string[] | "owner" {
  if (!t.resource && !t.thread) return "owner";
  if (!t.thread) return [t.resource];
  // A short or numeric thread id could be anything: its resource must show too.
  const weak = t.thread.length < 8 || /^\d+$/.test(t.thread);
  return weak && t.resource ? [t.thread, t.resource] : [t.thread];
}

type Readback = { ok: true } | { ok: false; code: "no_readback" | "readback_off_target" | "readback_not_fresh"; why: string };

/**
 * Whether one journaled read result proves the write: one record holds the quote, its own time is at or after `sentAt`, and
 * it (or the records around it) names the target. The first failing reason is the one the closest record missed.
 */
export function proves(text: string, quote: string, sentAt: Date, target: { resource: string; thread: string } | undefined): Readback {
  const q = collapse(quote);
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced(text));
  } catch {
    // A result that is not a record the kernel can read carries no message time: it cannot prove a fresh delivery.
    return collapse(unfenced(text)).includes(q) ? { ok: false, code: "readback_not_fresh", why: "the read's result is not one whose records carry their own times" } : { ok: false, code: "no_readback", why: "the quote is not in the read's result" };
  }
  const tokens = target ? tokensOf(target) : [];
  if (tokens === "owner") return { ok: false, code: "readback_off_target", why: "the write's target names no conversation a read can show: answer unverifiable" };
  const all: Rec[] = [];
  records(parsed, [], all);
  if (typeof parsed === "string") all.push({ own: [parsed], ids: [], context: [], times: [] });
  const quoted = all.filter((r) => r.own.some((s) => collapse(s).includes(q)));
  if (!quoted.length) return { ok: false, code: "no_readback", why: "the quote is not in one record of the read's result" };
  const onTarget = quoted.filter((r) => tokens.every((t) => [...r.ids, ...r.context].some((s) => hasToken(s, t))));
  if (!onTarget.length) return { ok: false, code: "readback_off_target", why: "the record holding the quote does not name the write's conversation" };
  // No allowance for a vendor clock behind the kernel's; a time the vendor gives in whole seconds is compared at that resolution.
  const sent = sentAt.getTime();
  if (!onTarget.some((r) => r.times.some((t) => t >= (t % 1000 === 0 ? Math.floor(sent / 1000) * 1000 : sent)))) return { ok: false, code: "readback_not_fresh", why: "the record holding the quote has no message time at or after this write was made" };
  return { ok: true };
}

/**
 * Whether the quote is part of the write's own words: its signed message fields when it declares them (`texts`), else its prose
 * strings, never an id, link or other token it names.
 */
export function quotedFromWrite(quote: string, sent: unknown, texts?: readonly string[]): boolean {
  const q = collapse(quote);
  if (texts?.length) return texts.some((s) => collapse(s).includes(q));
  const strings: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(sent);
  return strings.some((s) => /\s/.test(s.trim()) && collapse(s).includes(q));
}
