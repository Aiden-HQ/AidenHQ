// A task's repeat is a Paperclip routine with one trigger per cron line of its plain-English schedule (recurring.ts).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import pino from "pino";
import { expect, it } from "bun:test";
import { BadRequest } from "../src/board.js";
import type { Issue, Paperclip, Routine } from "../src/paperclip.js";
import { RecurringSchema, changeRecurring } from "../src/recurring.js";
import { Store } from "../src/store.js";

type Trigger = NonNullable<Routine["triggers"]>[number];
function fake() {
  const routines = new Map<string, Routine & { triggers: Trigger[] }>();
  let n = 0;
  const pc = {
    companyId: "c1",
    routine: async (id: string) => routines.get(id)!,
    updateIssue: async () => {},
    request: async (method: string, path: string, body: Record<string, unknown>) => {
      let m: RegExpExecArray | null;
      if (method === "POST" && path === "/api/companies/c1/routines") {
        const r = { id: `r${++n}`, title: String(body.title), status: String(body.status), triggers: [] as Trigger[] };
        routines.set(r.id, r);
        return r;
      }
      if ((m = /^\/api\/routines\/([^/]+)\/triggers$/.exec(path)) && method === "POST") routines.get(m[1]!)!.triggers.push({ id: `t${++n}`, kind: "schedule", enabled: true, label: String(body.label), cronExpression: String(body.cronExpression), timezone: String(body.timezone), nextRunAt: "2026-12-01T04:00:00Z" });
      else if ((m = /^\/api\/routine-triggers\/([^/]+)$/.exec(path)) && method === "PATCH") Object.assign([...routines.values()].flatMap((r) => r.triggers).find((t) => t.id === m![1])!, body.cronExpression ? { cronExpression: body.cronExpression, timezone: body.timezone, enabled: true } : { enabled: body.enabled });
      else if ((m = /^\/api\/routines\/([^/]+)$/.exec(path)) && method === "PATCH") Object.assign(routines.get(m[1]!)!, body);
      return {};
    },
  } as unknown as Paperclip;
  return { pc, routines };
}
const issue = { id: "i1", identifier: "WOR-1", status: "todo", assigneeUserId: "me", priority: "medium", labels: [] } as unknown as Issue;
const ctx = { me: "me", labels: [], assistant: "agent-1" };
const log = pino({ level: "silent" });
const set = (pc: Paperclip, store: Store, schedule: Record<string, unknown>) => changeRecurring(pc, store, ctx, issue, RecurringSchema.parse({ action: "set", schedule }), "Asia/Dubai", "12h", log);
const at = (t: string, days: string[] = ["weekdays"]) => ({ at: t, days });

it("a schedule is one routine with a trigger per cron line, edited in place", async () => {
  const { pc, routines } = fake();
  const store = new Store(":memory:");
  const v = await set(pc, store, at("08:00"));
  expect(routines.size).toBe(1);
  const r = [...routines.values()][0]!;
  expect(r.triggers.map((t) => [t.label, t.cronExpression, t.timezone])).toEqual([["repeats", "0 8 * * 1-5", "Asia/Dubai"]]);
  expect(v).toMatchObject({ summary: "Mon–Fri at 8:00 AM", schedule: "on weekdays at 08:00", paused: false, nextRunAt: "2026-12-01T04:00:00Z" });

  await set(pc, store, { crons: ["30 5 * * 1-5", "0 12,16 * * 1-5"] });
  expect(routines.size).toBe(1);
  expect(r.triggers.filter((t) => t.enabled).map((t) => [t.label, t.cronExpression])).toEqual([["repeats#1", "30 5 * * 1-5"], ["repeats#2", "0 12,16 * * 1-5"]]);
  expect(store.recurring("i1")).toMatchObject({ routineId: r.id, crons: ["30 5 * * 1-5", "0 12,16 * * 1-5"] });

  // Back to one line: the old trigger is turned on again, the extra ones off, and a pause stays a pause.
  await changeRecurring(pc, store, ctx, issue, { action: "pause" }, "Asia/Dubai", "12h", log);
  await set(pc, store, { at: "09:00", days: ["mon"] });
  expect(r.status).toBe("paused");
  expect(r.triggers.filter((t) => t.enabled).map((t) => [t.label, t.cronExpression])).toEqual([["repeats", "0 9 * * 1"]]);
});

it("a time-only schedule runs at that time on its day, and a repeat needs between and valid days", async () => {
  const { pc, routines } = fake();
  const store = new Store(":memory:");
  const v = await set(pc, store, { at: "07:00", days: ["monday"] });
  expect(v).toMatchObject({ summary: "Every Monday at 7:00 AM" });
  expect([...routines.values()][0]!.triggers.map((t) => t.cronExpression)).toEqual(["0 7 * * 1"]);
  await expect(set(pc, store, { every: "2 hours" })).rejects.toMatchObject({ message: expect.stringMatching(/needs between/) });
  await expect(set(pc, store, { at: "9am", days: ["funday"] })).rejects.toMatchObject({ message: expect.stringMatching(/isn't a day/) });
});

it("a schedule it can't read is a 400 with the reason and two examples that work", async () => {
  const { pc, routines } = fake();
  const store = new Store(":memory:");
  const err = await set(pc, store, { every: "10 minutes", between: ["09:00", "17:00"] }).catch((e) => e);
  expect(err).toBeInstanceOf(BadRequest);
  expect(err.message).toMatch(/at most every 15 minutes.*Try "\{ every: "2 hours"/);
  expect(routines.size).toBe(0);
});

it("repeats stored with a cadence become their cron text, so their next runs stay where they are", () => {
  const path = join(mkdtempSync(join(tmpdir(), "repeats-")), "board.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE repeats (issue_id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, cadence TEXT NOT NULL, time TEXT NOT NULL, anchor INTEGER NOT NULL, repos TEXT NOT NULL)");
  const put = db.prepare("INSERT INTO repeats VALUES (?, ?, ?, ?, ?, ?)");
  put.run("a", "ra", JSON.stringify({ kind: "weekly", weekday: "monday", interval: 1 }), "07:00", 11, "[]");
  put.run("b", "rb", JSON.stringify({ kind: "monthly_day", day: 5, interval: 3 }), "09:30", 2, '["acme/web"]');
  put.run("c", "rc", JSON.stringify({ kind: "monthly_weekday", nth: 1, weekday: "friday", interval: 1 }), "08:00", 11, "[]");
  db.close();
  const store = new Store(path);
  expect(store.recurring("a")).toEqual({ routineId: "ra", schedule: "0 7 * * 1", crons: ["0 7 * * 1"], repos: [] });
  expect(store.recurring("b")).toEqual({ routineId: "rb", schedule: "30 9 5 2,5,8,11 *", crons: ["30 9 5 2,5,8,11 *"], repos: ["acme/web"] });
  expect(store.recurring("c")?.crons).toEqual(["0 8 1-7 * 5"]);
});

it("a routine recorded before its triggers were made is resumed by a retry, not read as a finished repeat", async () => {
  // Paperclip creates the routine, then fails every trigger write (and the archive): the record stays, unfinished.
  const store = new Store(":memory:");
  let fail = true;
  let made = 0;
  const routines = new Map<string, Routine & { triggers: Trigger[] }>();
  const pc = {
    companyId: "c1",
    routine: async (id: string) => routines.get(id)!,
    updateIssue: async () => {},
    request: async (method: string, path: string, body: Record<string, unknown>) => {
      let m: RegExpExecArray | null;
      if (method === "POST" && path === "/api/companies/c1/routines") {
        const r = { id: `r${++made}`, title: String(body.title), status: String(body.status), triggers: [] as Trigger[] };
        routines.set(r.id, r);
        return r;
      }
      if ((m = /^\/api\/routines\/([^/]+)\/triggers$/.exec(path)) && method === "POST") {
        if (fail) throw new Error("paperclip down");
        routines.get(m[1]!)!.triggers.push({ id: `t${++made}`, kind: "schedule", enabled: true, label: String(body.label), cronExpression: String(body.cronExpression), timezone: String(body.timezone), nextRunAt: "2026-12-01T04:00:00Z" });
      } else if ((m = /^\/api\/routine-triggers\/([^/]+)$/.exec(path)) && method === "PATCH") {
        Object.assign([...routines.values()].flatMap((r) => r.triggers).find((t) => t.id === m![1])!, body.cronExpression ? { cronExpression: body.cronExpression, timezone: body.timezone, enabled: true } : { enabled: body.enabled });
      } else if ((m = /^\/api\/routines\/([^/]+)$/.exec(path)) && method === "PATCH") {
        if (fail) throw new Error("paperclip down");
        Object.assign(routines.get(m[1]!)!, body);
      }
      return {};
    },
  } as unknown as Paperclip;

  await expect(set(pc, store, at("08:00"))).rejects.toBeInstanceOf(Error);
  expect(routines.size).toBe(1); // the routine was made and recorded
  expect(store.recurring("i1")).toMatchObject({ routineId: "r1" });
  expect(routines.get("r1")!.triggers).toEqual([]); // but no trigger, and the archive failed
  expect(store.meta(`recurring_ready:i1`)).toBeUndefined();

  // Retry once Paperclip answers: the same routine gets its trigger, no second routine is made.
  fail = false;
  const v = await set(pc, store, at("08:00"));
  expect(routines.size).toBe(1);
  expect(routines.get("r1")!.triggers.map((t) => t.cronExpression)).toEqual(["0 8 * * 1-5"]);
  expect(store.meta(`recurring_ready:i1`)).toBe("1");
  expect(v).toMatchObject({ summary: "Mon–Fri at 8:00 AM" });
});

it("a row stored before the change still renders its schedule: its short words from cron, or its stored words", () => {
  const { recurringView } = require("../src/recurring.js") as typeof import("../src/recurring.js");
  // Stored plain English (what the old path saved for the owner's "every weekday at 8am").
  const words = recurringView({ routineId: "r1", schedule: "every weekday at 8am", crons: ["0 8 * * 1-5"], repos: [] }, undefined, "12h");
  expect(words.summary).toBe("Mon–Fri at 8:00 AM");
  expect(words.schedule).toBe("every weekday at 8am");
  // Stored as a bare cron (the legacy cadence conversion): what it says in words, from describeCron.
  const cron = recurringView({ routineId: "r2", schedule: "30 9 5 2,5,8,11 *", crons: ["30 9 5 2,5,8,11 *"], repos: [] }, undefined, "12h");
  expect(cron.summary).toBe("every 3 months, on the 5th, 9:30 AM");
});

it("the first Monday of every month at several times saves and reads back as one editable schedule", async () => {
  const { pc, routines } = fake();
  const store = new Store(":memory:");
  // The English parser's own lines for "the first Monday of every month at 9:30 and 16:00": the structured save takes them back.
  const v = await set(pc, store, { crons: ["0 9 1-7 * 1", "30 16 1-7 * 1"] });
  expect([...routines.values()][0]!.triggers.map((t) => t.cronExpression)).toEqual(["0 9 1-7 * 1", "30 16 1-7 * 1"]);
  expect(v).toMatchObject({ summary: "First Monday of each month at 9:00 AM and 4:30 PM" });
  // What the drawer shows is what a save sends back: the stored phrase parses to the same two lines.
  const again = await set(pc, store, { crons: [...store.recurring("i1")!.crons] });
  expect(again).toMatchObject({ summary: "First Monday of each month at 9:00 AM and 4:30 PM" });
  expect([...routines.values()][0]!.triggers.filter((t) => t.enabled).map((t) => t.cronExpression)).toEqual(["0 9 1-7 * 1", "30 16 1-7 * 1"]);
});

it("a schedule with its own zone is set in that zone, and a resume keeps it", async () => {
  const { pc, routines } = fake();
  const store = new Store(":memory:");
  const spec = { every: "2 hours", between: ["09:00", "17:00"] as [string, string], days: ["weekdays"], timezone: "America/New_York" };
  await set(pc, store, spec);
  const r = [...routines.values()][0]!;
  expect(r.triggers.map((t) => [t.cronExpression, t.timezone])).toEqual([["0 9-15/2 * * 1-5", "America/New_York"]]);
  expect(store.recurring("i1")?.zone).toBe("America/New_York");
  // Resume re-saves the triggers in the stored zone, not the instance's Asia/Dubai.
  await changeRecurring(pc, store, ctx, issue, { action: "pause" }, "Asia/Dubai", "12h", log);
  await changeRecurring(pc, store, ctx, issue, { action: "resume" }, "Asia/Dubai", "12h", log);
  expect(r.triggers.map((t) => t.timezone)).toEqual(["America/New_York"]);
  // An edit that leaves the zone out keeps it: "change it to 9am" must not move the repeat onto the instance's clock.
  await set(pc, store, { at: "09:00", days: ["weekdays"] });
  expect(r.triggers.map((t) => [t.cronExpression, t.timezone])).toEqual([["0 9 * * 1-5", "America/New_York"]]);
  expect(store.recurring("i1")?.zone).toBe("America/New_York");
});

it("saving only the repositories keeps the readable phrase, not a cron line", async () => {
  const { pc, routines } = fake();
  const store = new Store(":memory:");
  await set(pc, store, at("08:00"));
  const words = store.recurring("i1")!.schedule;
  expect(words).toBe("on weekdays at 08:00");
  // The drawer sends the same schedule back (as crons) when the owner only edits the repositories.
  await changeRecurring(pc, store, ctx, issue, { action: "set", schedule: { crons: [...store.recurring("i1")!.crons] }, repos: ["acme/web"] }, "Asia/Dubai", "12h", log);
  expect(store.recurring("i1")).toMatchObject({ schedule: words, repos: ["acme/web"] });
  expect([...routines.values()][0]!.triggers.map((t) => t.cronExpression)).toEqual(["0 8 * * 1-5"]);
});

it("a cron-only save keeps the owner's own phrase, so the window still reads in words after the save", async () => {
  const { pc, routines } = fake();
  const store = new Store(":memory:");
  // What the drawer sends for "every 2 hours on weekdays between 09:00 and 17:00": the crons, and the phrase the owner typed.
  const typed = { crons: ["0 9-15/2 * * 1-5"], timezone: "Asia/Dubai", words: "every 2 hours on weekdays between 09:00 and 17:00" };
  const v = await changeRecurring(pc, store, ctx, issue, RecurringSchema.parse({ action: "set", schedule: { crons: typed.crons, timezone: typed.timezone }, words: typed.words }), "Asia/Dubai", "12h", log);
  expect([...routines.values()][0]!.triggers.map((t) => t.cronExpression)).toEqual(["0 9-15/2 * * 1-5"]);
  expect(store.recurring("i1")!.schedule).toBe("every 2 hours on weekdays between 09:00 and 17:00");
  expect(v).toMatchObject({ summary: "Every 2 hours, Mon–Fri, 9:00 AM to 5:00 PM" });
  // The phrase is display only: one that reads to different triggers is dropped, never shown beside crons it doesn't describe.
  const off = await changeRecurring(pc, store, ctx, issue, RecurringSchema.parse({ action: "set", schedule: { crons: ["0 9 * * 1-5"] }, words: "every 2 hours on weekdays between 09:00 and 17:00" }), "Asia/Dubai", "12h", log);
  expect(store.recurring("i1")!.schedule).toBe("0 9 * * 1-5");
  expect(off).toMatchObject({ summary: "weekdays 9:00 AM" });
  expect([...routines.values()][0]!.triggers.map((t) => t.cronExpression)).toEqual(["0 9 * * 1-5"]);
});

it("a misspelled schedule field is refused, never dropped in favour of the instance's zone", () => {
  const spec = { at: "09:00", days: ["weekdays"], timeZone: "America/New_York" };
  expect(RecurringSchema.safeParse({ action: "set", schedule: spec }).success).toBe(false);
  expect(RecurringSchema.safeParse({ action: "set", schedule: { at: "09:00", days: ["weekdays"], timezone: "America/New_York" } }).success).toBe(true);
});
