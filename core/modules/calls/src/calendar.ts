import { isMap, readSetting, readTool, toolObject, z, type HostApi } from "@aidenhq/core-sdk";
import { control } from "./store.ts";

// The owner's calendar as the `calls` identity reads and writes it: the events with a Meet link, and Aiden on their guest list.

export type Meet = { id: string; series: string | null; account: string | null; title: string; start: Date; end: Date; url: string; guest: boolean; mine: boolean; organizer: string | null; canAdd: boolean; event: Record<string, unknown> };

/** A change to the calendar, filed by the work pass as a call effect: module code never writes inline. */
export const Change = z.discriminatedUnion("tool", [
  z.object({ tool: z.literal("calendar_set_guest"), args: z.object({ id: z.string(), account: z.string().optional(), email: z.string(), present: z.boolean() }) }),
  z.object({ tool: z.literal("calendar_create_call"), args: z.object({ title: z.string(), minutes: z.number(), guest: z.string(), request_key: z.string() }) }),
]);
export type Change = z.output<typeof Change>;

const MEET = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?=$|[/?#])/;
const CONNECTION = "google_workspace";

/** A Meet link reduced to the form the service takes, or undefined when it is not one. */
export function meetUrl(link: unknown): string | undefined {
  const code = typeof link === "string" ? MEET.exec(link.trim())?.[1] : undefined;
  return code ? `https://meet.google.com/${code}` : undefined;
}

/** Aiden's own address: what the owner typed, else what the service read after sign-in. */
export async function address(ctx: HostApi): Promise<string | undefined> {
  const set = await readSetting(ctx, "calls_address");
  return (typeof set === "string" && set ? set : (await control(ctx.db.query)).address)?.toLowerCase();
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** A timed, standing Meet call, with whether Aiden is a guest and whether the owner organised it. */
function meet(e: unknown, self: string | undefined, account: string | null): Meet | undefined {
  if (!isMap(e) || typeof e.id !== "string" || e.all_day === true || e.status === "cancelled") return undefined;
  const url = meetUrl(e.meet_link);
  if (!url) return undefined;
  const start = new Date(String(e.start));
  const end = new Date(String(e.end));
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return undefined;
  const guests = Array.isArray(e.attendees) ? e.attendees.filter(isMap) : [];
  const by = isMap(e.organizer) ? e.organizer : undefined;
  return {
    id: e.id,
    series: str(e.series_id),
    account,
    title: str(e.title) ?? "Untitled meeting",
    start,
    end,
    url,
    guest: self !== undefined && guests.some((g) => str(g.email)?.toLowerCase() === self),
    mine: !by || by.self === true,
    organizer: by ? (str(by.name) ?? str(by.email)?.split("@")[0] ?? null) : null,
    canAdd: e.owner_can_modify !== false,
    event: e,
  };
}

const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : isMap(v) && Array.isArray(v.items) ? v.items : []);

/** The Meet calls overlapping the window, across the owner's accounts. Throws when the calendar can't be read whole. */
export async function meets(ctx: HostApi, self: string | undefined, from: Date, to: Date): Promise<Meet[]> {
  const got = toolObject("calendar_list_events", await readTool(ctx, CONNECTION, "calendar_list_events", { start: from.toISOString(), end: to.toISOString(), full: true, max_results: 250 }));
  if (!Array.isArray(got.accounts)) return listOf(got).flatMap((e) => meet(e, self, null) ?? []);
  return got.accounts.filter(isMap).flatMap((a) => {
    if ("error" in a) throw new Error(`calendar_list_events failed for one account: ${String(a.error).slice(0, 300)}`);
    return listOf(a.result).flatMap((e) => meet(e, self, str(a.account)) ?? []);
  });
}

const at = (id: string, account: string | null) => ({ id, ...(account ? { account } : {}) });

/** The event read again: the call as it stands, or "gone" once cancelled, deleted or without its link. */
export async function reread(ctx: HostApi, self: string | undefined, id: string, account: string | null): Promise<Meet | "gone" | "unknown"> {
  try {
    const got = toolObject("calendar_get_event", await readTool(ctx, CONNECTION, "calendar_get_event", at(id, account)));
    return meet(got, self, account) ?? "gone";
  } catch (err) {
    return /Google API (404|410)\b/.test(err instanceof Error ? err.message : "") ? "gone" : "unknown";
  }
}

export const guestChange = (id: string, account: string | null, email: string, present: boolean): Change => ({ tool: "calendar_set_guest", args: { id, ...(account ? { account } : {}), email, present } });
