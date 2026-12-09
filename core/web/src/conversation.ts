// The conversation's shape, pure so it can be tested without React: how the comments become lines, which progress lines
// fold together, how the live reply text joins the thread, and a chat's short title.
import type { CommentView, Thread } from "./kernel-chat";

/** The speaker of a comment, as the chat draws it: the owner's bubble, an agent's reply, text from someone else, or a progress note. */
export type Line = { id: string; at: string; who: "me" | "agent" | "other" | "note"; name: string; text: string; fenced: boolean; /** An agent reply the owner marked "Not right". */ corrected: boolean };

export function lineOf(c: CommentView): Line {
  const base = { id: c.id, at: c.createdAt, name: c.author.name, text: c.body, corrected: c.corrected };
  if (c.kind === "notice" || c.author.kind === "system" || c.author.kind === "schedule") return { ...base, who: "note", fenced: false };
  if (c.author.kind === "me") return { ...base, who: "me", fenced: false };
  if (c.author.kind === "agent") return { ...base, who: "agent", fenced: false };
  // Someone else's words (a person, a connector): shown as text, never as markdown the page would render.
  return { ...base, who: "other", fenced: c.untrusted };
}

export type Folded<T> = T | { type: "fold"; key: string; at: string; until: string; items: T[] };

/**
 * Two or more progress lines in a row (same day, nothing else between them) become one fold, keyed by its first line so
 * it stays open while new lines arrive. A lone line is left as it is.
 */
export function foldNotes(lines: Line[]): Folded<Line>[] {
  const out: Folded<Line>[] = [];
  let run: Line[] = [];
  const flush = () => {
    if (run.length > 1) out.push({ type: "fold", key: `fold:${run[0]!.id}`, at: run[0]!.at, until: run.at(-1)!.at, items: run });
    else out.push(...run);
    run = [];
  };
  for (const l of lines) {
    if (l.who !== "note") {
      flush();
      out.push(l);
      continue;
    }
    if (run.length && new Date(run[0]!.at).toDateString() !== new Date(l.at).toDateString()) flush();
    run.push(l);
  }
  flush();
  return out;
}

/** What the live reply text of an attempt holds, joined as it streams in. */
export type Stream = { attempt: string; text: string } | null;
export const addDelta = (s: Stream, e: { attempt: string; delta: string }): Stream => (s && s.attempt === e.attempt ? { attempt: e.attempt, text: s.text + e.delta } : { attempt: e.attempt, text: e.delta });

/** How many agent replies a thread holds: the journaled reply is the final rendering once this grows past what a stream started at. */
export const agentReplies = (t: Pick<Thread, "comments">) => t.comments.filter((c) => c.author.kind === "agent" && c.kind === "comment").length;

/**
 * Where the agent is in this chat, in a word. The task's lane can't tell: it says queued for any open task without a run,
 * idle and failed ones too. Queued is real queued work (`working.queued`); a failure is the newest attempt ending in `failed`
 * with nothing running or queued.
 */
export type Live = "working" | "queued" | "failed" | "asking" | "idle";
export function liveOf(t: Pick<Thread, "working" | "attempts" | "waiting">): Live {
  const latest = t.attempts[0];
  // A parked attempt has no end yet, but it is waiting on the owner's reply: show the reply form, not "working".
  if (t.waiting?.kind === "reply" && t.waiting.toOwner) return "asking";
  if ((latest && !latest.endedAt) || (t.working && !t.working.queued)) return "working";
  if (t.working?.queued) return "queued";
  if (latest?.state === "failed") return "failed";
  return "idle";
}

/** The board's prefix (the part before the dash of an identifier): Markdown links that board's task references. */
export const prefixOf = (identifier: string) => identifier.split("-")[0] ?? "";

/**
 * A chat's title for its header: the first sentence or clause of its first line, cut at a word near `max` when there is none.
 * The full title is on hover.
 */
export function shortTitle(title: string, max = 56): string {
  const t = title.trim();
  if (t.length <= max) return t;
  const stop = /[.!?](\s|$)| — | – | - /.exec(t);
  if (stop && stop.index >= 12 && stop.index <= max) return t.slice(0, stop.index);
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,:;(—–-]+$/, "")}…`;
}

/** The run a reply came from: the newest attempt that had started by the reply and had not ended before it, as "Ran for 12s". */
export function runOf(attempts: { id: string; startedAt: string; endedAt: string | null }[], at: string): { id: string; seconds: number } | null {
  const t = Date.parse(at);
  let best: (typeof attempts)[number] | null = null;
  for (const a of attempts) {
    const start = Date.parse(a.startedAt);
    if (!a.endedAt || start > t || Date.parse(a.endedAt) < t - 2_000) continue;
    if (!best || start > Date.parse(best.startedAt)) best = a;
  }
  return best ? { id: best.id, seconds: Math.max(0, Math.round((Date.parse(best.endedAt!) - Date.parse(best.startedAt)) / 1000)) } : null;
}

/** "12s", or "3m 4s" from a minute on. */
export const ranFor = (seconds: number) => (seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`);
