import { z } from "zod";
import type { TodayPort } from "./ports.ts";
import { taskIdentifier } from "../kinds/index.ts";
import type { ModuleHost } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";

// Home's Today card: the owner's calendar, read through the module that declares `board.reads` `calendar_today` (google's own
// read tool), kept five minutes. A read that fails or an empty day leaves the card out. An open task whose words name an
// event's id is that event's prep.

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
const KEEP_MS = 5 * 60_000;
type Today = NonNullable<Awaited<ReturnType<TodayPort["today"]>>>;

export function todayPort(store: Store, m: ModuleHost, now: () => number = Date.now): TodayPort {
  const cache = new Map<string, { at: number; value: Today | undefined }>();
  return {
    async today(ws) {
      if (ws !== m.registry.ws) return undefined;
      const hit = cache.get(ws);
      if (hit && now() - hit.at < KEEP_MS) return hit.value;
      const { rows } = await store.pool.query("select contributor, entry from core.module_contributions where workspace_id = $1 and point = 'board.reads' and id = 'calendar_today'", [ws]);
      const decl = ReadDecl.safeParse(rows[0]?.entry);
      const owner = decl.success ? m.registry.modules.get(String(rows[0]?.contributor)) : undefined;
      // The read is the contributing module's own, and a read tool of that connection.
      if (!decl.success || !owner?.manifest.connections?.[decl.data.connection]?.tools?.read?.includes(decl.data.tool)) return undefined;
      const got = await m.readOwner({ connection: decl.data.connection, tool: decl.data.tool, args: {} }).catch(() => undefined);
      const day = got?.kind === "ok" ? Answer.safeParse(got.result) : undefined;
      let value: Today | undefined;
      if (day?.success && day.data.events.length) {
        const open = await store.pool.query("select number, body from core.tasks where workspace_id = $1 and status in ('open', 'waiting_owner') and exists (select 1 from unnest($2::text[]) e where strpos(body, e) > 0)", [ws, day.data.events.map((e) => e.id)]);
        const prep = (id: string) => open.rows.find((r) => String(r.body).includes(id))?.number;
        value = { timezone: day.data.timezone, events: day.data.events.map((e) => ({ ...e, start: inZone(e.start, day.data.timezone), ...(prep(e.id) === undefined ? {} : { prep: taskIdentifier(Number(prep(e.id))) }) })) };
      }
      cache.set(ws, { at: now(), value });
      return value;
    },
  };
}
// probe
