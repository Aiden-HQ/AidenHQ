import { z } from "@aidenhq/core-sdk";
import { Refused, type Graph } from "./graph.ts";

// The microsoft_365 reads, ported from the legacy service (modules/microsoft/connections/microsoft-365-mcp/src/tools.ts):
// small pages within a reply budget, each page's rest an opaque cursor that only its own tool follows, to its own Graph path.

const REPLY_MAX = 7500;
const BODY_MAX = 2500;
const READ_MAX = 2_000_000;
const FOLDER = ["inbox", "sentitems", "drafts", "archive"] as const;
const MSG = "id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,hasAttachments,webLink,bodyPreview";
const EVENT = "id,subject,start,end,isAllDay,isCancelled,location,organizer,isOrganizer,responseStatus,showAs,onlineMeeting,attendees,webLink,bodyPreview";
const TEXTUAL = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-sh|javascript))/;

// Graph's answers, loose where Graph adds fields.
const Item = z.record(z.string(), z.unknown());
const Page = z.object({ value: z.array(Item).default([]), "@odata.nextLink": z.string().optional() }).loose();
type Dict = Record<string, unknown>;
const isMap = (v: unknown): v is Dict => typeof v === "object" && v !== null && !Array.isArray(v);
const at = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => (isMap(o) ? o[k] : undefined), v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

const who = (r: unknown) => {
  const e = at(r, "emailAddress");
  return isMap(e) ? `${e.name ? `${text(e.name)} ` : ""}<${text(e.address).toLowerCase()}>` : undefined;
};
const utc = (t: unknown) => (text(at(t, "dateTime")) ? `${text(at(t, "dateTime")).replace(/\.\d+$/, "")}Z` : undefined);
const address = (a: unknown) => text(at(a, "emailAddress", "address")).toLowerCase();
function invitees(list: unknown[]) {
  // Rooms (type resource) are their own list, so an update that copies the three lists keeps each one's type.
  const people = list.filter((a) => address(a));
  const typed = (t: string) => people.filter((a) => (at(a, "type") ?? "required") === t).map(address);
  return {
    attendees: typed("required"),
    optional_attendees: typed("optional"),
    rooms: typed("resource"),
    responses: people.map((a) => ({ who: who(a), response: at(a, "status", "response") })),
  };
}
// A long description pages: an agent that replaces it must have read all of it first.
export const DESCRIPTION_MAX = 4000;
function description(all: string, offset: number) {
  const part = all.slice(offset, offset + DESCRIPTION_MAX);
  return { description: part, ...(offset + part.length < all.length ? { next_description_offset: offset + part.length } : {}) };
}
function event(e: Dict, full = false) {
  return {
    id: e.id, subject: text(e.subject), start: utc(e.start), end: utc(e.end), all_day: Boolean(e.isAllDay), cancelled: Boolean(e.isCancelled),
    location: text(at(e, "location", "displayName")) || undefined, organizer: who(e.organizer), is_organizer: Boolean(e.isOrganizer), my_response: at(e, "responseStatus", "response"),
    show_as: e.showAs, online_join_url: at(e, "onlineMeeting", "joinUrl") ?? undefined,
    // The invitees as calendar_update_event takes them (three address lists), and each one's answer.
    ...invitees(Array.isArray(e.attendees) ? e.attendees : []),
    etag: e["@odata.etag"], link: e.webLink,
    ...(full ? description(text(at(e, "body", "content")), 0) : { preview: text(e.bodyPreview).slice(0, 200) }),
  };
}
function message(m: Dict, body: number) {
  const content = text(at(m, "body", "content"));
  const list = (v: unknown) => (Array.isArray(v) ? v.map(who) : []);
  return {
    id: m.id, conversation_id: m.conversationId, subject: text(m.subject), from: who(m.from), to: list(m.toRecipients), cc: list(m.ccRecipients),
    received: m.receivedDateTime, is_read: m.isRead, has_attachments: m.hasAttachments, link: m.webLink,
    ...(body ? { body: content.slice(0, body), ...(content.length > body ? { body_truncated: true, rest: "read the rest with this message_id and body_offset" } : {}) } : { preview: text(m.bodyPreview).slice(0, 200) }),
  };
}
const file = (i: Dict) => ({
  id: i.id, name: i.name, mime_type: at(i, "file", "mimeType"), folder: Boolean(i.folder), size: i.size, modified: i.lastModifiedDateTime,
  modified_by: at(i, "lastModifiedBy", "user", "email") ?? at(i, "lastModifiedBy", "user", "displayName"), path: at(i, "parentReference", "path"), link: i.webUrl,
});

/** A page cursor: the tool that issued it, the Graph address of the page and how many of its items were answered. */
const Cursor = z.object({ t: z.string(), u: z.string(), s: z.number().int().min(0) });
type Cursor = z.infer<typeof Cursor>;
const encode = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decode(raw: string | undefined, tool: string, path: RegExp, graph: string): Cursor | undefined {
  if (!raw) return undefined;
  const bad = () => new Refused("cursor is the next_cursor a previous answer of this tool gave");
  let c: Cursor;
  try {
    c = Cursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  } catch {
    throw bad();
  }
  const u = URL.canParse(c.u) ? new URL(c.u) : undefined;
  if (c.t !== tool || !u || u.origin !== new URL(graph).origin || !path.test(u.pathname) || /%2e/i.test(c.u)) throw bad();
  return c;
}

/** One page of a Graph list within the reply budget; what Graph listed beyond it, or its next page, is the next cursor. */
async function list(g: Graph, name: string, path: RegExp, first: string, cursor: string | undefined, map: (x: Dict) => unknown) {
  const c = decode(cursor, name, path, g.api.graph);
  const url = c?.u ?? `${g.api.graph}${first}`;
  const r = await g.get(Page, url);
  const all = r.value.map(map);
  const items: unknown[] = [];
  let used = 0;
  let i = c?.s ?? 0;
  for (; i < all.length; i++) {
    const n = JSON.stringify(all[i]).length;
    if (items.length && used + n > REPLY_MAX) break;
    items.push(all[i]);
    used += n;
  }
  const next = i < all.length ? { t: name, u: url, s: i } : r["@odata.nextLink"] ? { t: name, u: r["@odata.nextLink"], s: 0 } : undefined;
  return { items, ...(next ? { next_cursor: encode(next), more: "call again with this next_cursor as cursor" } : {}) };
}

const instant = z.string().max(40).refine((s) => /(Z|[+-]\d\d:\d\d)$/.test(s) && !Number.isNaN(Date.parse(s)), "an ISO 8601 instant with Z or an offset").transform((s) => new Date(s).toISOString().replace(/\.000Z$/, "Z"));
const max = (dflt: number, top: number) => z.number().int().min(1).optional().transform((v) => Math.min(v ?? dflt, top));
const id = z.string().min(1).max(400);
const cursor = z.string().max(6000).optional();

export type Read = { description: string; input: z.ZodType; run(a: unknown, g: Graph): Promise<unknown> };
const read = <S extends z.ZodType>(description: string, input: S, run: (a: z.infer<S>, g: Graph) => Promise<unknown>): Read => ({ description, input, run: (a, g) => run(input.parse(a), g) });

const Me = z.object({ displayName: z.string().nullish(), mail: z.string().nullish(), userPrincipalName: z.string().nullish() }).loose();

export const reads: Record<string, Read> = {
  // Covered by the always-granted User.Read, so it answers whichever of mail and calendar the owner allowed.
  account_info: read("The owner's Microsoft 365 account: name and email address.", z.object({}), async (_a, g) => {
    const me = await g.get(Me, "/me?$select=displayName,mail,userPrincipalName");
    return { name: me.displayName ?? "", email: me.mail ?? me.userPrincipalName ?? "" };
  }),
  outlook_search: read(
    "Search the owner's Outlook mail (Graph $search over subject, body and people; empty query: the newest in a folder). Answers message ids, conversation ids and previews; read one with outlook_read_thread.",
    z.object({ query: z.string().max(300).optional(), folder: z.enum(FOLDER).optional(), max_results: max(20, 50), cursor }),
    (a, g) => {
      const q = a.query?.trim();
      const first = q ? `/me/messages?$search=${encodeURIComponent(`"${q.replace(/"/g, "")}"`)}&$top=${a.max_results}&$select=${MSG}` : `/me/mailFolders/${a.folder ?? "inbox"}/messages?$top=${a.max_results}&$orderby=receivedDateTime desc&$select=${MSG}`;
      return list(g, "outlook_search", /^\/v1\.0\/me\/(messages|mailFolders\/(inbox|sentitems|drafts|archive)\/messages)$/, first, a.cursor, (m) => message(m, 0));
    },
  ),
  outlook_read_thread: read(
    "Read one Outlook conversation, oldest first, as text: pass conversation_id, or a message_id to read its conversation. A long body says body_truncated: pass that message_id and body_offset for the rest.",
    z.object({ conversation_id: id.optional(), message_id: id.optional(), offset: z.number().int().min(0).optional(), body_offset: z.number().int().min(0).optional() }),
    async (a, g) => {
      if (a.body_offset !== undefined) {
        if (!a.message_id) throw new Refused("body_offset reads one message: pass its message_id");
        const m = await g.get(Item, `/me/messages/${encodeURIComponent(a.message_id)}?$select=id,body`);
        const all = text(at(m, "body", "content"));
        const part = all.slice(a.body_offset, a.body_offset + REPLY_MAX);
        return { message_id: m.id, body: part, ...(a.body_offset + part.length < all.length ? { next_body_offset: a.body_offset + part.length } : {}) };
      }
      let conv = a.conversation_id;
      if (!conv) {
        if (!a.message_id) throw new Refused("pass conversation_id, or a message_id to read its conversation");
        conv = text((await g.get(Item, `/me/messages/${encodeURIComponent(a.message_id)}?$select=conversationId`)).conversationId);
      }
      const r = await g.get(Page, `/me/messages?$filter=${encodeURIComponent(`conversationId eq '${conv.replace(/'/g, "''")}'`)}&$top=200&$select=${MSG},body`);
      const msgs = [...r.value].sort((x, y) => text(x.receivedDateTime).localeCompare(text(y.receivedDateTime)));
      // One page within the reply budget: whole messages (each body capped), then the offset to pass back for the rest.
      const out: unknown[] = [];
      let used = 0;
      let i = a.offset ?? 0;
      for (; i < msgs.length; i++) {
        const m = message(msgs[i] ?? {}, BODY_MAX);
        const n = JSON.stringify(m).length;
        if (out.length && used + n > REPLY_MAX) break;
        out.push(m);
        used += n;
      }
      return {
        conversation_id: conv, total: msgs.length, messages: out,
        ...(i < msgs.length ? { next_offset: i, more: "call again with this next_offset as offset" } : {}),
        ...(r["@odata.nextLink"] ? { note: "longer than 200 messages: the newest are not listed; search for them with outlook_search" } : {}),
      };
    },
  ),
  calendar_list_events: read(
    "The owner's Outlook calendar between two instants (recurring events expanded), times in UTC.",
    z.object({ start: instant, end: instant, max_results: max(50, 100), cursor }),
    (a, g) => list(g, "calendar_list_events", /^\/v1\.0\/me\/calendarView$/, `/me/calendarView?startDateTime=${encodeURIComponent(a.start)}&endDateTime=${encodeURIComponent(a.end)}&$top=${a.max_results}&$orderby=start/dateTime&$select=${EVENT}`, a.cursor, (e) => event(e)),
  ),
  calendar_get_event: read(
    "One Outlook calendar event by id, with its description and etag (what calendar_update_event's etag takes). A long description says next_description_offset: pass it as description_offset for the rest (a description that long can't be replaced through calendar_update_event).",
    z.object({ id, description_offset: z.number().int().min(0).optional() }),
    async (a, g) => {
      const e = await g.get(Item, `/me/events/${encodeURIComponent(a.id)}?$select=${EVENT},body`);
      return a.description_offset ? { id: e.id, ...description(text(at(e, "body", "content")), a.description_offset) } : event(e, true);
    },
  ),
  onedrive_search: read(
    "Search the owner's OneDrive (names and content).",
    z.object({ query: z.string().min(1).max(300), max_results: max(20, 50), cursor }),
    (a, g) => list(g, "onedrive_search", /^\/v1\.0\/me\/drive\/root\/search\(q='[^/]*'\)$/, `/me/drive/root/search(q='${encodeURIComponent(a.query.replace(/'/g, "''"))}')?$top=${a.max_results}`, a.cursor, file),
  ),
  onedrive_read_file: read(
    "One OneDrive file: its details, and its text when it is a text format (Word, Excel and PowerPoint files answer their link; open them there). Pages with offset.",
    z.object({ id, offset: z.number().int().min(0).optional() }),
    async (a, g) => {
      const item = await g.get(Item, `/me/drive/items/${encodeURIComponent(a.id)}`);
      const out = file(item);
      const download = item["@microsoft.graph.downloadUrl"];
      if (!TEXTUAL.test(text(at(item, "file", "mimeType"))) || typeof download !== "string" || !download.startsWith("https://")) return out;
      if (Number(item.size) > READ_MAX) return { ...out, note: `over ${READ_MAX / 1_000_000} MB: open it from its link` };
      // A pre-authenticated, short-lived link on Microsoft's file hosts: fetched without the Graph token.
      const all = await g.download(download);
      const from = a.offset ?? 0;
      const part = all.slice(from, from + REPLY_MAX);
      return { ...out, text: part, ...(from + part.length < all.length ? { next_offset: from + part.length } : {}) };
    },
  ),
};
