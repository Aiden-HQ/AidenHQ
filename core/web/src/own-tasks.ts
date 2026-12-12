// What Tasks (Mine, Delegated, All) and Home's "Your day" read from the board: the owner's own tasks by section, the
// delegated lanes, and the words a row shows. One place counts them, so Home's tiles and the Tasks page never disagree.
import { BUCKETS, type Assignee, type Board, type Bucket, type Card, type Lane, type WorkCard } from "./kernel-tasks";
import type { StatusTone } from "./ui";
import { SOURCE_NAMES, addDays, ago } from "./util";

type Buckets = Board["buckets"];

/** One word and one StatusDot tone for a task's status, on the agent page and the teammate page alike. */
export const TASK_WORD: Record<string, string> = { open: "Open", waiting_owner: "Needs you", done: "Done", cancelled: "Stopped" };
export const TASK_TONE = { open: "working", waiting_owner: "needs", done: "done", cancelled: "idle" } as const;
/** The tone of a task status the board names, else undefined. */
export const taskTone = (status: string): StatusTone | undefined => Object.entries(TASK_TONE).find(([k]) => k === status)?.[1];

/** Every task of Mine: the tab's count and Home's. */
export const mineCount = (mine: Buckets) => BUCKETS.reduce((n, b) => n + mine[b].length, 0);

/** Next Monday after `today` (YYYY-MM-DD): where Later's "Next week" goes. */
export const nextWeekOf = (today: string) => addDays(today, (8 - new Date(`${today}T00:00:00Z`).getUTCDay()) % 7 || 7);

/** Where a task waits until `date`: tomorrow in Tomorrow, within a week in This week, further out in Backlog; on the day it is in Today. */
export const parkOf = (today: string, date: string): Bucket => (date <= today ? "today" : date <= addDays(today, 1) ? "tomorrow" : date <= addDays(today, 7) ? "later" : "backlog");

export type Section = "new" | "today" | "upcoming" | "later";
/** Mine's sections, in order: New is the triage bucket, Upcoming every dated task, Later the undated backlog. `into`: where a move lands. */
export const SECTIONS: readonly { id: Section; name: string; into: Bucket }[] = [
  { id: "new", name: "New", into: "triage" },
  { id: "today", name: "Today", into: "today" },
  { id: "upcoming", name: "Upcoming", into: "tomorrow" },
  { id: "later", name: "Later", into: "backlog" },
];
/** Rows New shows before "Show all N". */
export const NEW_ROWS = 5;

/** A section's tasks: Upcoming is Tomorrow, This week and any dated task parked further out; Later is what has no date. */
export const cardsOf = (mine: Buckets, s: Section): Card[] =>
  s === "upcoming" ? [...mine.tomorrow, ...mine.later, ...mine.backlog.filter((c) => c.scheduled)] : s === "later" ? mine.backlog.filter((c) => !c.scheduled) : mine[s === "new" ? "triage" : "today"];

export const sectionOf = (mine: Buckets, id: string): Section | undefined => SECTIONS.find((s) => cardsOf(mine, s.id).some((c) => c.id === id))?.id;

/** Upcoming's tasks by date: a dated task under its day, Tomorrow's undated ones under tomorrow, the rest of the week's last. */
export function upcomingGroups(mine: Buckets, today: string): { label: string; cards: Card[] }[] {
  const tomorrow = addDays(today, 1);
  const label = (date: string) => (date === tomorrow ? `Tomorrow · ${dayDate(date)}` : dayDate(date));
  const by = new Map<string, Card[]>();
  const add = (date: string, c: Card) => by.set(date, [...(by.get(date) ?? []), c]);
  for (const c of mine.tomorrow) add(c.scheduled?.date ?? tomorrow, c);
  const undated: Card[] = [];
  for (const c of mine.later) (c.scheduled ? add(c.scheduled.date, c) : undated.push(c));
  for (const c of mine.backlog) if (c.scheduled) add(c.scheduled.date, c);
  const groups = [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, cards]) => ({ label: label(date), cards }));
  return undated.length ? [...groups, { label: "This week", cards: undated }] : groups;
}
const dayDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

/** Where a task came from: the labels that name a source (util SOURCE_NAMES), each with an icon kind. */
const KINDS: Record<string, "chat" | "mail" | "calendar" | "pr" | "doc"> = { "needs-response": "chat", email: "mail", "meeting-action": "calendar", "needs-review": "pr", engineer: "pr" };
export const SOURCES: Record<string, { name: string; kind: "chat" | "mail" | "calendar" | "pr" | "doc" }> = Object.fromEntries(Object.entries(SOURCE_NAMES).map(([label, name]) => [label, { name, kind: KINDS[label] ?? "doc" }]));
/** `name` is absent for a task made on the board itself: the default source is not worth saying on every row. */
export function sourceOf(c: Pick<Card, "labels">): { name?: string; kind: "chat" | "mail" | "calendar" | "pr" | "doc" } {
  const l = c.labels.find((x) => SOURCES[x.name]);
  return l ? SOURCES[l.name]! : { kind: "doc" };
}

/** An amber line for a task that waits: a person's reply (Intake's "Reply to <person>: …"), or something owed to the owner. */
export function waitingOf(c: Pick<Card, "labels" | "title" | "createdAt">, now = Date.now()): string | undefined {
  const named = c.labels.some((l) => l.name === "needs-response");
  const owed = c.labels.some((l) => l.name === "waiting-on");
  if (!named && !owed) return undefined;
  const person = named ? /^Reply to (.+?):/i.exec(c.title)?.[1] : undefined;
  return `${named ? (person ? `${person} is waiting for you` : "Waiting for your reply") : "Waiting on a reply"} · ${ago(c.createdAt, now)}`;
}

/** A task's one chip: its project, else its first label. */
function chipOf(card: Card, projects: Board["projects"]): string | undefined {
  const project = projects.find((p) => p.id === card.projectId)?.name;
  const label = card.labels.find((l) => l.name !== "daily-brief")?.name;
  return project ?? (label && (SOURCE_NAMES[label] ?? label)) ?? undefined;
}

export const DELEGATED: readonly { id: Lane; name: string }[] = [
  { id: "working", name: "Working" },
  { id: "needs_you", name: "Waiting on you" },
  { id: "blocked", name: "Blocked" },
  { id: "queued", name: "Queued" },
  { id: "done_today", name: "Done today" },
];

/** The agents' tasks by the kernel's lane, newest activity first. */
export function delegatedOf(work: WorkCard[]): Record<Lane, WorkCard[]> {
  const out: Record<Lane, WorkCard[]> = { working: [], needs_you: [], blocked: [], queued: [], done_today: [] };
  for (const c of [...work].sort((a, b) => b.activityAt.localeCompare(a.activityAt))) out[c.lane].push(c);
  return out;
}
/** Delegated's count: every open lane. */
export const delegatedCount = (g: Record<Lane, WorkCard[]>) => g.working.length + g.needs_you.length + g.blocked.length + g.queued.length;

/** What a delegated task is doing, in the board's own words for its lane. */
export function progressOf(c: WorkCard): string {
  if (c.failed && c.lane !== "done_today") return "Stopped on an error";
  if (c.lane === "working") return c.working?.since ? `Working · ${ago(c.working.since)}` : "Working";
  if (c.lane === "needs_you") return "Waiting on you";
  if (c.lane === "blocked") return c.openChildren > 0 ? `Waiting on ${c.openChildren} sub-task${c.openChildren === 1 ? "" : "s"}` : "Blocked";
  if (c.lane === "queued") return c.working?.queued ? "Queued to run" : "Queued";
  return c.status === "cancelled" ? "Stopped" : "Done";
}

/** Short names on rows: "You" for the owner, "Codex" for "Engineer · Codex". */
export const shortName = (a: Pick<Assignee, "kind" | "name"> | undefined) => (!a ? "" : a.kind === "me" ? "You" : a.name.replace(/^Engineer · /, ""));
/** Who holds a task. The board lists agents that can take work; a paused one still holds its tasks, so the card's own `name` stands in
 * and the task stays reassignable. */
export const personOf = (assignees: Assignee[], key: string | null | undefined, name?: string): Assignee | undefined =>
  key ? assignees.find((a) => a.key === key) ?? (name ? { key, kind: "agent", name } : undefined) : undefined;

/** The agent that filed a task: the board's `filedBy` carries the agent's name, not its id (core/src/board/reads/tasks.ts CARD). */
export const filerOf = (assignees: Assignee[], filedBy: string | null | undefined) => (filedBy ? assignees.find((a) => a.kind === "agent" && a.name === filedBy) : undefined);

/** A finished task has no one to hand it to. */
export const assignable = (c: Pick<Card, "status">) => c.status !== "done" && c.status !== "cancelled";

/** What Home's "Your day" reads: today's tasks, and the sizes of New and Upcoming. */
export const dayOf = (b: Board) => ({
  today: b.buckets.today.map((c) => ({ id: c.id, identifier: c.identifier, title: c.title, carried: c.carried, chip: chipOf(c, b.projects) })),
  triage: b.buckets.triage.length,
  week: cardsOf(b.buckets, "upcoming").length,
});
