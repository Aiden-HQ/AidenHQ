import { test } from "bun:test";
import { isMap } from "@aidenhq/core-sdk";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentId, type TaskId } from "../../../src/kinds/index.ts";
import type { ToolResult } from "../../../src/writes/index.ts";
import { drainModule, type HostWorld } from "../../../test/modhost-world.ts";
import { append } from "../../../src/events/index.ts";
import { until } from "../../../test/until.ts";
import { moduleRoot } from "./world.ts";

// What the Meetings journeys share: the fixtures and the tool, source and store helpers (the files keep their own world and `h`).

export type Dict = Record<string, unknown>;

export const EVENT = {
  id: "evt-1",
  title: "Launch review",
  start: "2026-12-07T06:00:00Z",
  end: "2026-12-07T06:45:00Z",
  organizer: { email: "owner@example.test", self: true },
  attendees: [{ email: "owner@example.test", self: true }, { name: "Dana Example", email: "dana@example.test" }],
  attachments: [],
};

// The filer skips meetings older than 14 days at filing time; the fixtures' fixed dates age, so a journey that files moves its meeting to a few days ago.
export const startedDaysAgo = (x: HostWorld, id: string, days: number) => store(x, `update mod_meetings.meetings set start_at = now() - interval '${days} days', end_at = now() - interval '${days} days' where id = '${id}'`);

export const OTHER = { ...EVENT, id: "evt-2", title: "Launch review (design)", attendees: [{ name: "Dana Example", email: "dana@example.test" }] };

export const EXTRACTION = {
  summary: "The team reviewed the launch checklist and agreed to ship the beta on Monday.",
  decisions: [{ text: "Ship the beta on Monday", kind: "explicit" }],
  actions: [
    { owner: "Sam Owner", action: "Send the budget to finance", deadline: "Friday", source_quote: "I will send the budget to finance by Friday.", mine: true, due: "2026-12-11" },
    { owner: "Dana Example", action: "Book the venue for the offsite", deadline: null, mine: false },
  ],
  open_questions: [],
  context: [],
  people: ["Dana Example", "Sam Owner"],
  topics: ["launch"],
};

export let step = 0;

const noraId = async (x: HostWorld) => AgentId.parse((await x.q("select id from core.agents where workspace_id = $1 and key = 'meetings'", [x.ws]))[0]?.id);

// One task of Nora's whose attempt makes the given tool calls in order; resolves with their results.
export async function attempt(x: HostWorld, calls: { tool: string; args: unknown; connection?: string }[]): Promise<ToolResult[]> {
  const agent = await noraId(x);
  let out: ToolResult[] | undefined;
  // Only this task's attempt makes the calls: a task the module's own routine filed meanwhile reaches the same agent and body.
  const mine = Promise.withResolvers<TaskId>();
  x.bodies.set(agent, async (a) => {
    if (a.task !== (await mine.promise)) return {};
    const got: ToolResult[] = [];
    for (const c of calls) got.push(await a.tool(`${c.tool}#${step++}`, { connection: c.connection ?? "meetings", tool: c.tool, args: c.args }));
    out = got;
    return {};
  });
  mine.resolve(await x.task(agent));
  return until("Nora's calls to answer", async () => out, 30_000);
}

/** The calendar stand-in's state for one event id (null deletes it), as a meeting_match lookup by id reads it. */
export async function setCalendarEvent(x: HostWorld, id: string, event: unknown): Promise<void> {
  if (event === null) await x.db.owner.pool.query("delete from mod_google.calendar_events where id = $1", [id]);
  else await x.db.owner.pool.query("insert into mod_google.calendar_events (id, event) values ($1, $2::jsonb) on conflict (id) do update set event = excluded.event", [id, JSON.stringify(event)]);
}

export async function run(x: HostWorld, calls: { tool: string; args: unknown; connection?: string }[]): Promise<Dict[]> {
  // The calendar stand-in keeps every event a meeting_match offers, so a later lookup by id sees the event's last known state.
  for (const c of calls) {
    if (c.tool !== "meeting_match") continue;
    const events = isMap(c.args) && Array.isArray(c.args.events) ? c.args.events : [];
    for (const e of events) if (isMap(e) && typeof e.id === "string") await setCalendarEvent(x, e.id, e);
  }
  return (await attempt(x, calls)).map((r) => {
    if (r.kind !== "ok") throw new Error(`${r.kind}: ${JSON.stringify(r)}`);
    const v = typeof r.result === "string" ? JSON.parse(r.result) : r.result;
    return v as Dict; // as: a tool result the test asserts on next
  });
}

// The `meetings` source: connected by the kernel when Meetings loads. Each check runs a source pass first.
export async function connect(x: HostWorld) {
  const api = x.core.sources;
  if (!api) throw new Error("the meetings source did not load");
  // The routine task a published meeting wakes runs a body that calls nothing.
  x.bodies.set(await noraId(x), async () => ({}));
  return async <T>(what: string, done: () => Promise<T | undefined | false>) =>
    until(what, async () => {
      x.clock.offsetMs += 120_000;
      await api.due();
      await drainModule(x, "meetings");
      return done();
    }, 20_000);
}

// Meetings' own schema, read as its owner (the app role holds no grant on a module's store).
export const store = async (x: HostWorld, sql: string) => (await x.db.owner.tx((t) => t.query(sql))).rows;

// The module's own wake for what it owes: its tick.
export async function tick(x: HostWorld) {
  await drainModule(x, "meetings");
  await x.tx((w) => append(w.tx, w.ws, { source: "meetings", sourceId: `tick:work:${step++}`, kind: "meetings.tick", actor: { kind: "system" }, body: { name: "work", slot: String(step) } }));
  await drainModule(x, "meetings");
}

export const published = (x: HostWorld) => x.q("select source_id, kind from events.log where source = 'meetings' and kind = 'meeting_published' order by position");

export const HAND_ACTIONS = [
  "- [ ] Sam Owner — Send the budget to finance (due: Friday)",
  "- [ ] Dana Example — Book the venue for the offsite",
];

// A note the owner edited by hand: only its Actions section is compared on publish; the rest is their text.
export async function handEdit(x: HostWorld, actions: string[]): Promise<string> {
  const note = ["# Launch review", "", "## Summary", "", "My own words.", "", "## Actions", "", ...actions, "", "## Open Questions", "", "- None recorded", ""].join("\n");
  await x.db.owner.tx((t) => t.query("update mod_meetings.meetings set note = $1, note_hash = 'edited', note_edited = true where id = 'evt-1'", [note]));
  return note;
}

// A note the owner edited by hand: only its Actions section is compared on publish. Each row edits the published note's
// action lines, publishes again, and checks what was refused or kept.
export const SELF_REVIEW = "Mudit — Self-review the deck";

export const HAND_ROWS: { name: string; lines: string[]; extraction?: Dict; refused?: string; state?: string; owners?: string[]; pubs?: number }[] = [
  { name: "an action only the note lists, in a `-` bullet, is refused with the line and the way out", lines: [...HAND_ACTIONS, `- [ ] ${SELF_REVIEW}`], refused: `- [ ] ${SELF_REVIEW}` },
  { name: "an action only the note lists, in a `*` bullet, is refused too", lines: [...HAND_ACTIONS, `* [ ] ${SELF_REVIEW}`], refused: `* [ ] ${SELF_REVIEW}` },
  { name: "a deliberate prose line in keep_as_prose adds no action", lines: [...HAND_ACTIONS, `- [ ] ${SELF_REVIEW}`], extraction: { keep_as_prose: [`- [ ] ${SELF_REVIEW}`] }, state: "kept_user_edits", owners: ["Sam Owner", "Dana Example"], pubs: 2 },
  { name: "a keep_as_prose entry written without the bullet accounts for its line", lines: [...HAND_ACTIONS, `- [ ] ${SELF_REVIEW}`], extraction: { keep_as_prose: [SELF_REVIEW] }, state: "kept_user_edits", owners: ["Sam Owner", "Dana Example"], pubs: 2 },
  {
    name: "actions written with another bullet or a checked box still match",
    lines: ["* [ ] Sam Owner — Send the budget to finance (due: Friday)", "+ [x] Dana Example — Book the venue for the offsite"],
    state: "kept_user_edits",
    owners: ["Sam Owner", "Dana Example"],
    pubs: 1,
  },
];

// Matching a registered document to the calendar. Each row is one document, the calendar events it is checked against and
// the verdict written by hand; `after` first matches (and, with `publish`, publishes) an earlier revision of the document.
export const attachment = (file: string, title = `${file} - Notes by Gemini`) => ({ file_id: file, title, url: `https://docs.example.test/${file}` });

export const attachedTo = (file: string) => [attachment(file)];

export const dana = { name: "Dana Example", email: "dana@example.test" };

export const bob = { name: "Bob Example", email: "bob@example.test" };

const LGROUP = "L-Group Staff Meeting (bi-weekly)";

const LGROUP_SERIES = "pm6cps9i4lppnqppdh3tc0573g";

export type Ev = { id: string; title: string; start: string; end: string; series_id?: string; attendees?: unknown[]; attached?: string; attachments?: { file_id?: string; title?: string; url?: string }[] };

export const cal = (e: Ev) => ({ ...EVENT, id: e.id, title: e.title, start: e.start, end: e.end, ...(e.series_id ? { series_id: e.series_id } : {}), attendees: e.attendees ?? EVENT.attendees, attachments: e.attachments ?? (e.attached ? attachedTo(e.attached) : []) });

export const lg = (day: string, attached?: string): Ev => ({ id: `${LGROUP_SERIES}_${day.replaceAll("-", "")}T170000Z`, series_id: LGROUP_SERIES, title: LGROUP, start: `${day}T17:00:00Z`, end: `${day}T18:00:00Z`, ...(attached ? { attached } : {}) });

export const weekly = (day: string, attached?: string, extra: Partial<Ev> = {}): Ev => ({
  id: `evt-weekly-${day.replaceAll("-", "")}`,
  series_id: "series-weekly",
  title: "Weekly sync",
  start: `${day}T17:55:00Z`,
  end: `${day}T18:25:00Z`,
  attendees: [],
  ...(attached ? { attached } : {}),
  ...extra,
});

// An unrelated meeting whose span plus the match window reaches the late notes document's edit time (2026-02-03T12:00:00Z).
const AT_EDIT: Ev = { id: "evt-payroll", title: "Payroll", start: "2026-02-03T09:45:00Z", end: "2026-02-03T10:30:00Z", attendees: [] };

export const SOLO = { title_guesses: [], people: ["Dana Example"] };

export type MatchRow = {
  name: string;
  file: string;
  events: Ev[];
  hints?: { title_guesses: string[]; people: string[] };
  after?: { events: Ev[]; hints?: { title_guesses: string[]; people: string[] }; publish?: boolean; file?: string };
  /** The event it matches; with `strong`, at the auto-match score. */
  matches?: string;
  strong?: boolean;
  /** Publish the row's document once matched, proving its note goes out. */
  publish?: boolean;
  /** Otherwise: never these events, and a verdict that waits for the owner or finds nothing. */
  never?: string[];
  /** The agent's title guess may legitimately match another event: only the `never` events are ruled out. */
  anyStatus?: boolean;
  status?: "unmatched";
};

export const MATCH_ROWS: MatchRow[] = [
  { name: "a note saved the day after stays on its attached event when a later event only shares an attendee", file: "doc-attached", hints: { title_guesses: ["Cascade session"], people: ["Dana Example"] },
    events: [{ id: "evt-cascade", title: "Cascade session", start: "2026-12-06T11:00:00Z", end: "2026-12-06T12:00:00Z", attached: "doc-attached" }, { id: "evt-later", title: "Something else", start: "2026-12-07T07:00:00Z", end: "2026-12-07T08:00:00Z" }], matches: "evt-cascade" },
  { name: "a note saved the next day moves to a later meeting whose title shares one word", file: "doc-stale-inlag", hints: SOLO,
    events: [{ id: "evt-stale", title: "Cascade Sync", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z", attached: "doc-stale-inlag" }, { id: "evt-planning", title: "Cascade Planning", start: "2026-12-07T07:00:00Z", end: "2026-12-07T08:00:00Z" }], matches: "evt-planning" },
  { name: "a file reused the next day for another meeting never takes the earlier meeting", file: "doc-reused", hints: { title_guesses: ["Cascade session"], people: ["Dana Example"] },
    after: { events: [{ id: "evt-monday", title: "Cascade session", start: "2026-12-06T10:00:00Z", end: "2026-12-06T11:00:00Z", attached: "doc-reused" }], hints: { title_guesses: ["Cascade session"], people: ["Dana Example"] }, publish: true },
    events: [{ id: "evt-monday", title: "Cascade session", start: "2026-12-06T10:00:00Z", end: "2026-12-06T11:00:00Z", attached: "doc-reused" }, { id: "evt-tuesday", title: "Something else", start: "2026-12-07T10:00:00Z", end: "2026-12-07T11:00:00Z" }], never: ["evt-monday"] },
  { name: "an all-stopword title a later meeting shares never takes the earlier meeting", file: "doc-sync", hints: { title_guesses: ["Weekly Sync"], people: ["Dana Example", "Bob Example"] },
    events: [{ id: "evt-sync", title: "Weekly Sync", start: "2026-12-06T10:00:00Z", end: "2026-12-06T11:00:00Z", attached: "doc-sync" }, { id: "evt-sync-later", title: "Weekly Sync", start: "2026-12-07T09:30:00Z", end: "2026-12-07T10:30:00Z", attendees: [dana, bob] }], never: ["evt-sync"] },
  { name: "a first-ever transcript ingested long after its meeting keeps its attached occurrence", file: "doc-late", hints: SOLO,
    events: [{ id: "evt-late", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-late" }], matches: "evt-late", strong: true },
  { name: "a first-ever late transcript keeps its attachment when another meeting shares one title word", file: "doc-late-shared", hints: SOLO,
    events: [{ id: "evt-late-shared", title: "Cascade rollout readiness", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-late-shared" }, { id: "evt-budget", title: "Cascade budget review", start: "2026-12-03T06:00:00Z", end: "2026-12-03T07:00:00Z" }], matches: "evt-late-shared", strong: true },
  { name: "a first-ever late transcript matches the event whose whole title its title contains", file: "doc-late-shared", hints: SOLO,
    events: [{ id: "evt-cascade", title: "Cascade", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-late-shared" }], matches: "evt-cascade", strong: true },
  { name: "a first-ever late document is not vetoed by a later meeting sharing one word of its two-word title", file: "doc-sync-one-word", hints: SOLO,
    events: [{ id: "evt-sync-own", title: "Weekly Sync", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attached: "doc-sync-one-word" }, { id: "evt-sync-planning", title: "Weekly Planning", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z" }], matches: "evt-sync-own" },
  { name: "a first-ever late document is not vetoed when the one shared word is a title stopword", file: "doc-stopword-shared", hints: SOLO,
    events: [{ id: "evt-cascade-sync", title: "Cascade Sync", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attached: "doc-stopword-shared" }, { id: "evt-cascade-planning", title: "Cascade Planning", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z" }], matches: "evt-cascade-sync" },
  { name: "a first-ever late document is not vetoed by a later meeting titled with one shared word", file: "doc-late-sync", hints: SOLO,
    events: [{ id: "evt-sync-own", title: "Cascade Sync", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-late-sync" }, { id: "evt-sync-later", series_id: "series-sync", title: "Sync", start: "2026-12-07T06:00:00Z", end: "2026-12-07T07:00:00Z" }], matches: "evt-sync-own" },
  { name: "a first-ever late document keeps its filename title when the agent guesses another title", file: "doc-late", hints: { title_guesses: ["Dana follow-up"], people: ["Dana Example"] },
    events: [{ id: "evt-late", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-late" }], matches: "evt-late" },
  { name: "an unrelated meeting that fits the edit time does not displace a first-ever late attachment", file: "doc-late", hints: SOLO,
    events: [{ id: "evt-late", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-late" }, { id: "evt-payroll", title: "Payroll", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z" }], matches: "evt-late", strong: true },
  { name: "a first-seen reused document with a later title guess does not claim its stale attachment", file: "doc-reused-guess", hints: { title_guesses: ["Payroll"], people: ["Dana Example"] },
    events: [{ id: "evt-stale", title: "Cascade session", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-reused-guess" }, { id: "evt-payroll", title: "Payroll", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z" }], never: ["evt-stale"], anyStatus: true },
  { name: "a first-ever late attachment whose event title does not name the document is not restored", file: "doc-late-unrelated", hints: SOLO,
    events: [{ id: "evt-hr", title: "HR planning", start: "2026-11-20T06:00:00Z", end: "2026-11-20T07:00:00Z", attached: "doc-late-unrelated" }], never: ["evt-hr"] },
  { name: "a first-seen reused document still titled for an earlier occurrence does not claim it", file: "doc-sync-late", hints: { title_guesses: [], people: [] },
    events: [{ id: "evt-week1", title: "Weekly Sync", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attendees: [], attached: "doc-sync-late" }, { id: "evt-week2", title: "Weekly Sync", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z", attendees: [] }], never: ["evt-week1"] },
  { name: "a first-seen late document does not overwrite a meeting another file already holds", file: "doc-late-held",
    after: { file: "doc-held-first", events: [{ id: "evt-held", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z", attached: "doc-late-held" }], hints: SOLO, publish: true },
    events: [{ id: "evt-held", title: "Launch review", start: "2026-12-06T06:00:00Z", end: "2026-12-06T06:45:00Z", attached: "doc-late-held" }], never: ["evt-held"] },
  { name: "a first-ever late document is not claimed for one occurrence of a recurring series", file: "doc-series-late", hints: SOLO,
    events: [{ id: "evt-series1", series_id: "series-weekly", title: "Product Weekly", start: "2026-11-30T06:00:00Z", end: "2026-11-30T06:45:00Z", attached: "doc-series-late" }, { id: "evt-series2", series_id: "series-weekly", title: "Design review", start: "2026-12-07T06:00:00Z", end: "2026-12-07T06:45:00Z" }], never: ["evt-series1", "evt-series2"] },
  { name: "a late transcript claims the recurring-series occurrence its title names", file: "doc-lg", hints: SOLO, events: [lg("2025-02-10", "doc-lg")], matches: lg("2025-02-10").id, strong: true },
  { name: "an unattached late transcript claims the recurring-series occurrence its title names", file: "doc-lg", hints: SOLO,
    events: [lg("2025-02-10"), lg("2025-03-10")], matches: lg("2025-02-10").id, strong: true, publish: true },
  { name: "an unattached late transcript does not claim a same-date occurrence on one shared title word", file: "doc-budget-late", hints: SOLO,
    events: [{ id: "evt-budget", title: "Budget", start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z" }], never: ["evt-budget"] },
  { name: "an unattached late transcript matches an occurrence with the same one-word title", file: "doc-standup-late", hints: SOLO,
    events: [{ id: "evt-standup", title: "Standup", start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z" }], matches: "evt-standup", strong: true },
  { name: "an unattached late transcript is not claimed by an agent title guess", file: "doc-lg", hints: { title_guesses: ["Budget planning"], people: ["Dana Example"] },
    events: [{ id: "evt-budget-planning", title: "Budget planning", start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z" }], never: ["evt-budget-planning"] },
  { name: "later instances inheriting a transcript's attachment do not veto its occurrence", file: "doc-lg", hints: SOLO,
    events: [lg("2025-02-10", "doc-lg"), lg("2025-02-24", "doc-lg"), lg("2025-03-10", "doc-lg")], matches: lg("2025-02-10").id, strong: true },
  { name: "a late transcript claims its occurrence when only the Gemini notes of that meeting are linked to it", file: "doc-lg", hints: SOLO,
    after: { file: "doc-lg-notes", events: [lg("2025-02-10", "doc-lg-notes")], hints: SOLO },
    events: [lg("2025-02-10", "doc-lg")], matches: lg("2025-02-10").id },
  { name: "a transcript edited during a later occurrence still matches the occurrence its title names", file: "doc-lg-during", hints: SOLO,
    events: [lg("2025-02-10", "doc-lg-during"), lg("2025-03-10", "doc-lg-during")], matches: lg("2025-02-10").id },
  { name: "a transcript first registered during the next occurrence matches the day its title names", file: "doc-lg-next", hints: SOLO,
    events: [
      { id: "evt-lg-day1", series_id: "series-lg-daily", title: "L-Group Staff Meeting (daily)", start: "2025-02-10T17:00:00Z", end: "2025-02-10T18:00:00Z", attached: "doc-lg-next" },
      { id: "evt-lg-day2", series_id: "series-lg-daily", title: "L-Group Staff Meeting (daily)", start: "2025-02-11T17:00:00Z", end: "2025-02-11T18:00:00Z", attached: "doc-lg-next" },
    ], matches: "evt-lg-day1" },
  { name: "a late transcript naming two same-date occurrences matches neither", file: "doc-lg", hints: SOLO,
    events: [
      { ...lg("2025-02-10", "doc-lg"), id: "evt-lg-a" },
      { ...lg("2025-02-10", "doc-lg"), id: "evt-lg-b", start: "2025-02-10T17:30:00Z", end: "2025-02-10T18:30:00Z" },
    ], status: "unmatched" },
  { name: "a transcript whose recording starts after midnight claims the occurrence its title date falls inside", file: "doc-midnight", hints: SOLO,
    events: [{ id: "evt-midnight", title: "Late review", start: "2026-12-01T23:30:00Z", end: "2026-12-02T00:30:00Z", attached: "doc-midnight" }], matches: "evt-midnight" },
  { name: "a correction to a late-matched transcript carries its occurrence forward", file: "doc-lg-fix", hints: SOLO,
    after: { events: [lg("2025-02-10", "doc-lg-fix"), lg("2025-03-10", "doc-lg-fix")], hints: SOLO },
    events: [lg("2025-02-10", "doc-lg-fix"), lg("2025-03-10", "doc-lg-fix")], matches: lg("2025-02-10").id },
  // The edit-time rescoring used to drop the attached event of a series, leaving a 17-point vacation block to review or reject.
  { name: "a note attached to a recurring event, saved the next day while a vacation block covers the edit, matches its event", file: "doc-recurring",
    events: [
      { id: "evt-bd_20261206", series_id: "evt-bd", title: "Global BD Priority", start: "2026-12-06T11:00:00Z", end: "2026-12-06T12:00:00Z", attendees: [], attached: "doc-recurring" },
      { id: "evt-vac", title: "Sandeep [vacation]", start: "2026-12-07T06:00:00Z", end: "2026-12-07T10:00:00Z" },
    ], matches: "evt-bd_20261206" },
  // A first-ever dated Gemini notes document attached to one occurrence of a recurring series, saved long past the lag:
  // its own occurrence when the later instances each already carry their own distinct notes documents.
  { name: "a first-ever late Gemini notes doc claims its recurring-series occurrence when later instances have their own docs", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120")], matches: "evt-weekly-20260106" },
  { name: "an unrelated meeting at the edit time does not block that recurring-series notes rescue", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120"), AT_EDIT], matches: "evt-weekly-20260106" },
  { name: "a first-ever late recurring-series notes doc is not claimed when a later occurrence has no notes of its own", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13"), weekly("2026-01-20", "doc-weekly-0120")], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc stays unmatched with an unrelated edit-time meeting when a later occurrence has no notes", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13"), weekly("2026-01-20", "doc-weekly-0120"), AT_EDIT], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc is not claimed when its series ends at that occurrence", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late")], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc stays unmatched with an unrelated edit-time meeting when its series ends", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), AT_EDIT], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc is not claimed when two later occurrences share one attachment", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13", "doc-weekly-shared"), weekly("2026-01-20", "doc-weekly-shared")], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc stays unmatched with an unrelated edit-time meeting when later occurrences share an attachment", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13", "doc-weekly-shared"), weekly("2026-01-20", "doc-weekly-shared"), AT_EDIT], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc is not claimed when a later occurrence starts on the edit's local date", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-02-03", "doc-weekly-0203", { start: "2026-02-03T16:00:00Z", end: "2026-02-03T16:30:00Z" })], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc stays unmatched with an unrelated edit-time meeting when a later occurrence is on the edit date", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-02-03", "doc-weekly-0203", { start: "2026-02-03T16:00:00Z", end: "2026-02-03T16:30:00Z" }), AT_EDIT], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc is not claimed when a later same-date occurrence shares its title", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-06", "doc-weekly-samedate", { id: "evt-weekly-20260106-b", start: "2026-01-06T19:00:00Z", end: "2026-01-06T19:30:00Z" }), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120")], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc stays unmatched with an unrelated edit-time meeting when a later same-date occurrence shares its title", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"), weekly("2026-01-06", "doc-weekly-samedate", { id: "evt-weekly-20260106-b", start: "2026-01-06T19:00:00Z", end: "2026-01-06T19:30:00Z" }), weekly("2026-01-13", "doc-weekly-0113"), weekly("2026-01-20", "doc-weekly-0120"), AT_EDIT], status: "unmatched" },
  // Shared non-note attachments (or a shared notes document) alongside each later occurrence's own notes do not veto the rescue.
  { name: "a shared agenda attachment beside each later occurrence's own notes does not block the late recurring-series notes rescue", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"),
      weekly("2026-01-13", undefined, { attachments: [attachment("doc-agenda", "Weekly sync agenda"), attachment("doc-weekly-0113")] }),
      weekly("2026-01-20", undefined, { attachments: [attachment("doc-agenda", "Weekly sync agenda"), attachment("doc-weekly-0120")] })], matches: "evt-weekly-20260106" },
  { name: "a shared agenda attachment beside each later occurrence's own notes does not block the rescue through the edit-time path", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"),
      weekly("2026-01-13", undefined, { attachments: [attachment("doc-agenda", "Weekly sync agenda"), attachment("doc-weekly-0113")] }),
      weekly("2026-01-20", undefined, { attachments: [attachment("doc-agenda", "Weekly sync agenda"), attachment("doc-weekly-0120")] }), AT_EDIT], matches: "evt-weekly-20260106" },
  { name: "a shared Gemini notes document beside each later occurrence's own notes does not block the rescue", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"),
      weekly("2026-01-13", undefined, { attachments: [attachment("doc-weekly-shared"), attachment("doc-weekly-0113")] }),
      weekly("2026-01-20", undefined, { attachments: [attachment("doc-weekly-shared"), attachment("doc-weekly-0120")] })], matches: "evt-weekly-20260106" },
  // Later attachments that are not Gemini notes (agendas, slides, or untitled files) do not prove the document is occurrence-specific.
  { name: "a first-ever late recurring-series notes doc is not claimed when later occurrences carry only distinct agendas", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"),
      weekly("2026-01-13", undefined, { attachments: [attachment("doc-agenda-0113", "Weekly sync agenda")] }),
      weekly("2026-01-20", undefined, { attachments: [attachment("doc-agenda-0120", "Weekly sync slides")] })], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc stays unmatched through the edit-time path when later occurrences carry only distinct agendas", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"),
      weekly("2026-01-13", undefined, { attachments: [attachment("doc-agenda-0113", "Weekly sync agenda")] }),
      weekly("2026-01-20", undefined, { attachments: [attachment("doc-agenda-0120", "Weekly sync slides")] }), AT_EDIT], status: "unmatched" },
  { name: "a first-ever late recurring-series notes doc is not claimed when later attachments have no Gemini notes title", file: "doc-recurring-notes-late",
    events: [weekly("2026-01-06", "doc-recurring-notes-late"),
      weekly("2026-01-13", undefined, { attachments: [{ file_id: "doc-weekly-0113", url: "https://docs.example.test/doc-weekly-0113" }] }),
      weekly("2026-01-20", undefined, { attachments: [{ file_id: "doc-weekly-0120", url: "https://docs.example.test/doc-weekly-0120" }] })], status: "unmatched" },
];

// Who files what: one meeting published, its filing driven to the end, and the labels (with the other person's title) it filed.
export const FOLLOW_UPS = {
  ...EXTRACTION,
  actions: [
    ...EXTRACTION.actions,
    { owner: "Dana Example", action: "Send the deck", deadline: null, mine: false, owed_to_owner: true },
    { owner: "Alex", action: "Update the tracker", deadline: null, mine: false, owed_to_owner: true },
    { owner: "Aiden", action: "Track the KPI", deadline: null, mine: false },
  ],
};

export const GUESTS = [{ email: "owner@example.test", self: true }, { name: "Dana Example", email: "dana@example.test" }, { name: "Alex Smith", email: "alex.s@example.test" }, { name: "Alex Jones", email: "alex.j@example.test" }];

export async function filedFor(x: HostWorld, fileId: string, event: Dict | undefined, extraction: Dict, title?: string): Promise<{ labels: string[]; title: string }[]> {
  const [reg] = await run(x, [{ tool: "source_register_drive_document", args: { file_id: fileId } }]);
  const id = String(reg?.source_id);
  const meetingId = event ? String(event.id) : `unscheduled:${id}`;
  if (event) await run(x, [{ tool: "meeting_match", args: { source_id: id, calendar_status: "ok", events: [event] } }]);
  else await run(x, [{ tool: "meeting_resolve", args: { source_id: id, choice: "unscheduled", note: "Coffee with Dana about the budget" } }]);
  await run(x, [{ tool: "meeting_publish", args: { source_id: id, extraction, ...(title ? { title } : {}) } }]);
  await startedDaysAgo(x, meetingId, 1);
  const pass = await connect(x);
  await pass("the publication is announced", async () => (await published(x)).length === 1);
  await until("the publication settles", async () => {
    await store(x, "update mod_meetings.publications set next_at = now() where filed_at is null");
    await tick(x);
    await x.core.pass();
    return (await store(x, "select filed_at from mod_meetings.publications"))[0]?.filed_at != null;
  }, 240_000);
  return (await x.q("select t.labels, t.title from core.task_markers m join core.tasks t on t.id = m.task_id where m.filer = 'meetings' and m.marker like $1 order by t.number", [`meeting:${meetingId}:%`])) as { labels: string[]; title: string }[]; // as: rows the test asserts on next
}

// The worklist shape 0006 and 0007 leave: every column the worker reads, and nothing 0006 replaced.
export const WORKLIST = {
  files: ["account", "announced_at", "claim", "claim_until", "fails", "file_id", "listed_at", "listed_revision", "next_at", "read_at", "read_revision", "title", "why"],
  sources: ["claim", "claim_until", "fails", "next_at"],
  publications: ["claim", "claim_until", "fails", "filed_at", "legacy", "next_at", "position"],
};

export const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

export const A_SHA = "1093350b91d2f2e03886f8794faa474033661641bdb6b1fabcdae7528379f723";

const B_SHA = "d26a521ee5d6209433a999ae0f4c74f2eaffa6ea274f257c784cc51e9a9a9bdb";

export const MODULE = new URL("..", import.meta.url).pathname;

const MIGRATIONS = join(MODULE, "migrations");

const EXPAND_ONLY = join(MODULE, "test/fixtures/0006_worklist_expand_only.sql");

export const worklistShape = async (x: HostWorld) => {
  const rows = await store(
    x,
    `select table_name, column_name from information_schema.columns
     where table_schema = 'mod_meetings' and ((table_name = 'files' and column_name in ('${WORKLIST.files.join("','")}'))
       or (table_name = 'sources' and column_name in ('${WORKLIST.sources.join("','")}'))
       or (table_name = 'publications' and column_name in ('${WORKLIST.publications.join("','")}')))`,
  );
  return Object.fromEntries(Object.keys(WORKLIST).map((t) => [t, rows.filter((r) => r.table_name === t).map((r) => String(r.column_name)).sort()]));
};

export const ledger = (x: HostWorld) => store(x, "select file, sha256 from mod_meetings.aidenhq_migrations order by file");

export const worklist = (x: HostWorld) =>
  store(
    x,
    "select to_regclass('mod_meetings.skipped_files') as skipped, to_regclass('mod_meetings.actions_filed') as actions, (select count(*)::int from information_schema.columns where table_schema = 'mod_meetings' and table_name = 'sources' and column_name = 'attempts') as attempts",
  );

// A module root as the release before this change left it: 0006 as the file that release shipped and no 0007 yet.
export function shipped(expandOnly: boolean): { root: string; dir: string } {
  const root = moduleRoot();
  const dir = join(root, "meetings/migrations");
  rmSync(join(dir, "0007_worklist_converge.sql"));
  rmSync(join(dir, "0006_worklist.sql.accepted"));
  if (expandOnly) writeFileSync(join(dir, "0006_worklist.sql"), readFileSync(EXPAND_ONLY));
  return { root, dir };
}

export const release = (dir: string) => {
  copyFileSync(join(MIGRATIONS, "0006_worklist.sql"), join(dir, "0006_worklist.sql"));
  copyFileSync(join(MIGRATIONS, "0007_worklist_converge.sql"), join(dir, "0007_worklist_converge.sql"));
  copyFileSync(join(MIGRATIONS, "0006_worklist.sql.accepted"), join(dir, "0006_worklist.sql.accepted"));
};

// An install whose ledger holds either shape of 0006 loads on the restored 0006, and the upgrade applies only its new 0007.
export const LEDGER_ROWS: { name: string; expandOnly: boolean; sha: string; first?: Dict }[] = [
  { name: "the released 0006", expandOnly: false, sha: A_SHA },
  { name: "the .12 expand-only 0006, which the file's declared predecessor accepts", expandOnly: true, sha: B_SHA, first: { skipped: "mod_meetings.skipped_files", actions: "mod_meetings.actions_filed", attempts: 1 } },
];
