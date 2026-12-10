import { createHash } from "node:crypto";
import { z } from "zod";
import type { TodayPort } from "./ports.ts";
import { append } from "../events/index.ts";
import { errText, taskIdentifier, type WorkspaceId } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";

// Home's Today card: the owner's calendar, read through the module that declares `board.reads` `calendar_today` (google's own
// read tool). A request never reads a vendor: the board's own timer (one pass a minute, `tick`) keeps one slot per workspace and Home
// reads the slot with its age. The slot is read again when it is five minutes old, when the day it was read for has ended, and when
// the calendar's connection, account or module is not the one it was read from. A failed read keeps the last answer beside its
// error. An open task whose words name an event's id is that event's prep.

const ReadDecl = z.object({ id: z.string(), connection: z.string(), tool: z.string() });
// A zone Intl knows and starts that are instants or dates: anything else hides the card instead of breaking Home's render.
const zoneOk = (z: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    return true;
  } catch {
    return false;
  }
};
const Answer = z.object({ timezone: z.string().refine(zoneOk, "a time zone"), events: z.array(z.object({ id: z.string(), start: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "an instant or a date"), title: z.string(), all_day: z.boolean(), url: z.string().optional() })) });
/** An instant written as local time in `zone` with its offset (`2026-12-09T09:30:00+04:00`); a date (an all-day event) stays as it is. Sources
 * answer in the offset of the calendar each event came from, so every start is rendered in the one zone the card names. */
export function inZone(start: string, zone: string): string {
  if (!/T\d{2}:\d{2}/.test(start)) return start;
  const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "longOffset" });
  const p = Object.fromEntries(f.formatToParts(new Date(start)).map((x) => [x.type, x.value]));
  const off = (p.timeZoneName ?? "GMT").replace("GMT", "") || "+00:00";
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${off}`;
}
const REFRESH_MS = 5 * 60_000;
const TICK_MS = 60_000;
// The board's own bound on one read, well inside the tool's 300 s ceiling.
const READ_MS = 60_000;
type Day = z.infer<typeof Answer>;
type Slot = { print: string; day?: Day; zone?: string; readAt?: Date; attemptAt?: Date; error?: string; shown: string; /** A read that outran the board's bound and has not ended: no second one starts beside it. */ pending?: Promise<unknown> };

/** The calendar date `at` falls on in `zone`. */
const dayOf = (at: Date, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

/**
 * Home's Today: the port Home reads and the pass that keeps its slot. `start` runs the pass every minute (and once now); a test
 * calls `tick` itself. A change of what the card shows (its events, its error, its day ending) appends one `board.today` event,
 * which the Board turns into a `home` refresh.
 */
export function todayPort(store: Store, m: ModuleHost, now: () => number = Date.now, readMs: number = READ_MS): TodayPort & { tick(): Promise<void>; start(): void; stop(): void } {
  const slots = new Map<WorkspaceId, Slot>();
  let seq = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;

  const declared = async (ws: WorkspaceId) => {
    const { rows } = await store.pool.query("select contributor, entry from core.module_contributions where workspace_id = $1 and point = 'board.reads' and id = 'calendar_today'", [ws]);
    const decl = ReadDecl.safeParse(rows[0]?.entry);
    const owner = decl.success ? m.registry.modules.get(String(rows[0]?.contributor)) : undefined;
    // The read is the contributing module's own, and a read tool of that connection.
    if (!decl.success || !owner?.manifest.connections?.[decl.data.connection]?.tools?.read?.includes(decl.data.tool)) return undefined;
    const c = (await store.pool.query("select status, account, connected_at from core.connections where workspace_id = $1 and name = $2 and module = $3", [ws, decl.data.connection, owner.name])).rows[0];
    const accounts = (await store.pool.query("select account, is_default from core.connection_accounts where workspace_id = $1 and connection = $2 order by account", [ws, decl.data.connection])).rows.map((r) => `${String(r.account)}${r.is_default === true ? "*" : ""}`);
    return { ...decl.data, print: `${owner.name}@${owner.digest}|${String(c?.status)}|${String(c?.account)}|${String(c?.connected_at)}|${accounts.join(",")}` };
  };
  /** What the card shows from a slot at `at`: events only for the day they were read for. */
  const view = (slot: Slot, at: Date) => {
    const live = slot.day && slot.zone && slot.readAt && dayOf(slot.readAt, slot.zone) === dayOf(at, slot.zone) ? slot.day : undefined;
    return { day: live, expired: slot.day !== undefined && live === undefined };
  };
  const signature = (slot: Slot, at: Date) => createHash("sha256").update(JSON.stringify([view(slot, at).day, slot.error ?? null, slot.readAt?.toISOString() ?? null])).digest("hex");
  const publish = async (ws: WorkspaceId, slot: Slot, at: Date) => {
    const sig = signature(slot, at);
    if (sig === slot.shown) return;
    await store.tx((tx) => append(tx, ws, { source: "core", sourceId: `board.today:${now()}:${++seq}`, kind: "board.today", actor: { kind: "system" }, body: {} }));
    // Only once the append committed: a failed one is tried again at the next pass.
    slot.shown = sig;
  };

  async function pass(ws: WorkspaceId): Promise<void> {
    const at = new Date(now());
    const decl = await declared(ws);
    let slot = slots.get(ws);
    if (!decl) {
      if (slot) {
        slots.delete(ws);
        // The card goes with the module or its connection.
        await store.tx((tx) => append(tx, ws, { source: "core", sourceId: `board.today:${now()}:${++seq}`, kind: "board.today", actor: { kind: "system" }, body: {} }));
      }
      return;
    }
    // Another source than the one the slot was read from (the account changed, the connection came back, the module moved): its events are not the owner's now.
    if (slot && slot.print !== decl.print) {
      slot = undefined;
      slots.delete(ws);
    }
    const fresh = slot === undefined;
    slot ??= { print: decl.print, shown: "" };
    slots.set(ws, slot);
    const due = fresh || slot.attemptAt === undefined || at.getTime() - slot.attemptAt.getTime() >= REFRESH_MS || (slot.day !== undefined && view(slot, at).expired);
    if (!due) return void (await publish(ws, slot, at));
    slot.attemptAt = at;
    // One read at a time: a read still out from a pass that gave up on it is waited for, not joined by another.
    if (slot.pending) return void (await publish(ws, slot, at));
    const call = m.readOwner({ connection: decl.connection, tool: decl.tool, args: {} });
    const mine = call.finally(() => {
      if (slot.pending === mine) delete slot.pending;
    });
    slot.pending = mine;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((res) => void (timeout = setTimeout(res, readMs, "late")));
    const settle = async (got: Awaited<typeof call> | { kind: "failed"; error: string }, done: Date): Promise<void> => {
      // What was read for another source than the one now is dropped, and read again at the next pass.
      if (slots.get(ws) !== slot || (await declared(ws))?.print !== decl.print) return void delete slot.attemptAt;
      if (got.kind === "ok") {
        const day = Answer.safeParse(got.result);
        if (!day.success) slot.error = "the calendar's answer was not the day's events";
        // The tool chose its day when it began: an answer that crossed midnight in its own zone is for the day that ended, and is read again.
        else if (dayOf(at, day.data.timezone) !== dayOf(done, day.data.timezone)) return void delete slot.attemptAt;
        else {
          slot.day = day.data;
          slot.zone = day.data.timezone;
          slot.readAt = done;
          delete slot.error;
        }
      } else slot.error = (got.kind === "failed" ? got.error : got.kind === "refused" ? got.why : "the calendar's read has no known outcome").slice(0, 300);
      await publish(ws, slot, done);
    };
    const got = await Promise.race([call, late]).catch((e: unknown) => ({ kind: "failed" as const, error: errText(e) }));
    clearTimeout(timeout);
    mine.catch(() => {});
    if (got === "late") {
      slot.error = `the calendar did not answer within ${Math.round(readMs / 1000)} s`;
      await publish(ws, slot, new Date(now()));
      // The answer that comes after the board gave up is still the calendar's: it replaces the error.
      void call.then((r) => settle(r, new Date(now())), () => {}).catch((e: unknown) => console.error("board: a late calendar answer failed", errText(e)));
      return;
    }
    await settle(got, new Date(now()));
  }

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      // The one workspace this host serves.
      await pass(m.registry.ws);
    } catch (e) {
      console.error("board: the calendar pass failed", errText(e));
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      timer ??= setInterval(() => void tick(), TICK_MS);
      timer.unref();
      void tick();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
    async today(ws) {
      if (ws !== m.registry.ws) return undefined;
      // A slot is the owner's only while its source is the one declared now (a disconnect, another default account or a disabled module
      // ends it at once, not at the next pass). No slot yet (the kernel just started) is a calendar not yet read, which is not an empty day.
      const decl = await declared(ws);
      if (!decl) return undefined;
      const slot = slots.get(ws);
      if (!slot || slot.print !== decl.print) return { read: { at: null, error: null } };
      const read = { at: slot.readAt ? slot.readAt.toISOString() : null, error: slot.error ?? null };
      const { day } = view(slot, new Date(now()));
      if (!day || !day.events.length) return { read };
      const open = await store.pool.query("select number, body from core.tasks where workspace_id = $1 and status in ('open', 'waiting_owner') and exists (select 1 from unnest($2::text[]) e where strpos(body, e) > 0)", [ws, day.events.map((e) => e.id)]);
      const prep = (id: string) => open.rows.find((r) => String(r.body).includes(id))?.number;
      return { read, today: { timezone: day.timezone, events: day.events.map((e) => ({ ...e, start: inZone(e.start, day.timezone), ...(prep(e.id) === undefined ? {} : { prep: taskIdentifier(Number(prep(e.id))) }) })) } };
    },
  };
}
