// The library's board-side projections, pure so they are tested without Paperclip or the kernel:
//   - the Scheduled page's rows (GET /api/scheduled): an installed recipe's routine and the owner's repeating tasks, each with its
//     last result. Read from Paperclip's routines and the kernel's runs; nothing is stored.
//   - Aiden's recipe suggestions after a connection: which fitting recipes to offer, once each, ever.
// The web build reads this file too (Library.tsx's titleOf), so it imports nothing but types.
import type { AgentJob } from "./timeline.js";

/**
 * A connection module a library entry needs (`optional`: used when connected, never blocks install). `title` is what the owner
 * calls it ("GitHub": the module's sign-in label or setup flow title, from compile); its name in words stands in without one.
 */
export interface LibraryNeed {
  module: string;
  title?: string;
  optional: boolean;
  /** Off on this instance: the owner turns it on from its Library entry (`entry`, its id) before connecting it. */
  installed?: boolean;
  entry?: string;
  connected: boolean;
}
/** The library row the board serves (GET /api/modules/browse), as far as Scheduled and the suggestions read it. */
export interface LibraryRow {
  name: string;
  id: string;
  kind: "recipe" | "module";
  description: string;
  tier: string;
  installed: boolean;
  needs: LibraryNeed[];
  sample?: string;
}

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
/** "stale-pr-nudge" → "Stale PR nudge": sentence case, with the short words people write in capitals (PR, CI, CRM). */
export const titleOf = (name: string) => cap(name.replace(/-/g, " ")).replace(/\b(prs?|ai|ci|crm|cto|ceo|api)\b/gi, (m) => m.toUpperCase());
export const needTitle = (n: Pick<LibraryNeed, "module" | "title">) => n.title ?? titleOf(n.module);

// ------------------------------------------------------------------ Scheduled

export interface ScheduledLast {
  at: string | null;
  /** null: no verdict (still running, stopped, or a repeat's run, whose outcome the kernel doesn't tie to the routine). */
  ok: boolean | null;
  summary: string;
  fix?: { label: string; href: string };
}
export interface ScheduledRow {
  id: string;
  kind: "recipe" | "repeat";
  title: string;
  ref: string;
  routine: string;
  words?: string;
  crons?: string[];
  timezone: string | null;
  nextRunAt: string | null;
  paused: boolean;
  last: ScheduledLast | null;
}

/** A run that started within this long before the routine's last trigger is that trigger's run (the job starts after it fires). */
export const JOB_AFTER_TRIGGER_MS = 120_000;
const FAILED = new Set(["failed", "lost", "timeout"]);
const firstLine = (s: string, max = 200) => s.split("\n")[0]!.trim().slice(0, max);

/**
 * A recipe's last result, from the routine's jobs since its last trigger (quiet ones included: the kernel marks a run that only
 * closed its task and sent nothing). "Nothing needed your attention" only for such a run, known to have ended; a trigger with no
 * job listed (queued, refused, not yet admitted) is "No result yet", never an all clear. A failed run names what to do next from
 * the recipe's needs and the readiness predicate (a need that isn't connected now), never from the error's wording.
 */
export function lastOf(o: { triggeredAt?: string | null; jobs: AgentJob[]; needs: LibraryNeed[] }): ScheduledLast | null {
  const job = o.jobs[0];
  const trig = o.triggeredAt ? Date.parse(o.triggeredAt) : NaN;
  const started = job?.started_at ?? job?.ended_at ?? null;
  if (job && started && (Number.isNaN(trig) || Date.parse(started) >= trig - JOB_AFTER_TRIGGER_MS)) {
    if (job.state === "running" || job.state === "admitted") return { at: started, ok: null, summary: "Running now" };
    if (job.state === "done") return { at: job.ended_at ?? started, ok: true, summary: job.quiet ? "Nothing needed your attention" : "Sent you its message" };
    if (FAILED.has(job.state)) {
      const down = o.needs.find((n) => !n.connected && !n.optional) ?? o.needs.find((n) => !n.connected);
      return {
        at: job.ended_at ?? started,
        ok: false,
        summary: firstLine(job.error ?? "") || "The run failed.",
        ...(down ? { fix: { label: `Reconnect ${needTitle(down)}`, href: `#/setup/${down.module}?return=scheduled` } } : {}),
      };
    }
    return { at: job.ended_at ?? started, ok: null, summary: "Stopped before it finished" };
  }
  return o.triggeredAt ? { at: o.triggeredAt, ok: null, summary: "No result yet" } : null;
}

// ------------------------------------------------------------------ suggestions

/** Library entries Aiden may offer on his own: a person has checked them (official or verified), and every need is connected. */
const OFFERED = new Set(["official", "verified"]);

/**
 * The recipes to suggest now. With `module`, those that need it (a connection just finished); without, every recipe that fits
 * what is connected (startup, for completions the board missed while it was down). A recipe with nothing to connect is the
 * Library's to show, not a suggestion after a connection.
 */
export function fitting(rows: LibraryRow[], module?: string): LibraryRow[] {
  return rows.filter(
    (r) =>
      r.kind === "recipe" && !r.installed && OFFERED.has(r.tier) && r.needs.length > 0 &&
      r.needs.every((n) => n.optional || n.connected) &&
      (!module || r.needs.some((n) => n.module === module && n.connected)),
  );
}

export interface SuggestDeps {
  rows: () => Promise<LibraryRow[]>;
  /** Records `library_suggested:<recipe>` once, ever: true only for the caller that recorded it. */
  claim: (key: string) => boolean;
  /** One message for the owner (the board's one notify), with markdown links. */
  send: (text: string) => void;
  /** The Library's install dialog for an entry. */
  link: (id: string) => string;
}
const MOST = 3;
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Offers the fitting recipes once each. Every fitting recipe is recorded as offered, but the message lists at most three, so a
 * connection made when ten fit says three and never repeats itself later. Returns the recipes it listed.
 */
export async function suggest(d: SuggestDeps, module?: string): Promise<string[]> {
  const rows = await d.rows();
  const fresh = fitting(rows, module).filter((r) => d.claim(`library_suggested:${r.name}`));
  if (!fresh.length) return [];
  const listed = fresh.slice(0, MOST);
  // What the recipe does, then its sample labelled as an example (the sample's bold would read as a real finding).
  const lines = listed.map((r) => {
    const what = oneLine(r.description).replace(/[^.!?]$/, "$&.");
    return `- **${titleOf(r.name)}**: ${what}${r.sample ? ` Example: "${oneLine(r.sample).replaceAll("**", "")}"` : ""} [Install](${d.link(r.id)})`;
  });
  const head = module ? `${needTitle(rows.flatMap((r) => r.needs).find((n) => n.module === module) ?? { module })} is connected.` : "Your connections are ready for more.";
  d.send(`${head} ${listed.length === 1 ? "This recipe fits" : `${listed.length} recipes fit`}:\n${lines.join("\n")}`);
  return listed.map((r) => r.name);
}
