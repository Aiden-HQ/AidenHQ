// The microsoft_365 tools: Outlook mail and calendar and OneDrive through Graph, as the owner. Reads answer small pages; writes
// are `destructive` in module.yaml, so each call reaching here is a record the reviewer (or the owner) already approved.
import { randomBytes } from "node:crypto";
import type { Tool } from "@aidenhq/sdk/module-mcp";
import type { Auth } from "@aidenhq/sdk/vendor/oauth";
import { GRAPH, granted, type GraphCall } from "./graph.js";
import { SEND_HEADER } from "./feed.js";
import type { State } from "./state.js";

type Args = Record<string, unknown>;
const REPLY_MAX = 7500, READ_MAX = 2_000_000;
const str = (v: unknown, name: string, max = 10_000): string => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new Error(`${name} is a text of at most ${max} characters`);
  return v;
};
const opt = (v: unknown, name: string, max = 10_000) => (v === undefined || v === null || v === "" ? undefined : str(v, name, max));
const count = (v: unknown, dflt: number, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? Math.min(v, max) : dflt);
const instant = (v: unknown, name: string) => {
  const s = str(v, name, 40);
  if (!/(Z|[+-]\d\d:\d\d)$/.test(s) || Number.isNaN(Date.parse(s))) throw new Error(`${name} is an ISO 8601 instant with Z or an offset`);
  return new Date(s).toISOString().replace(/\.000Z$/, "Z");
};
const emails = (v: unknown, name: string) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 100 || v.some((x) => typeof x !== "string" || !/^[^\s@<>]+@[^\s@<>]+$/.test(x))) throw new Error(`${name} is a list of email addresses`);
  return v as string[];
};
const recipients = (list: string[]) => list.map((address) => ({ emailAddress: { address } }));
const who = (r: any) => r?.emailAddress ? `${r.emailAddress.name ? `${r.emailAddress.name} ` : ""}<${String(r.emailAddress.address ?? "").toLowerCase()}>` : undefined;
const utc = (t: any) => (t?.dateTime ? `${String(t.dateTime).replace(/\.\d+$/, "")}Z` : undefined);
/** A page cursor is the next link Graph gave this same tool: only a link under the tool's own Graph path is followed, so a cursor never reaches another tool's data. */
const cursorOf = (v: unknown, ...paths: string[]) => {
  const c = opt(v, "cursor", 4000);
  if (c && !paths.some((p) => c.startsWith(`${GRAPH}${p}`))) throw new Error("cursor is the next_cursor a previous answer of this tool gave");
  return c;
};
const page = (r: any, items: unknown[]) => ({ items, ...(r?.["@odata.nextLink"] ? { next_cursor: r["@odata.nextLink"], more: "call again with this next_cursor as cursor" } : {}) });

// Each tool's needs: every group must hold one of its scopes.
const MAIL_READ = [["Mail.ReadWrite", "Mail.Read"]], MAIL_WRITE = [["Mail.ReadWrite"]], MAIL_SEND = [["Mail.ReadWrite"], ["Mail.Send"]];
const CAL_READ = [["Calendars.ReadWrite", "Calendars.Read"]], CAL_WRITE = [["Calendars.ReadWrite"]], FILES = [["Files.Read", "Files.Read.All", "Files.ReadWrite"]];

function event(e: any, full = false) {
  return {
    id: e.id, subject: e.subject ?? "", start: utc(e.start), end: utc(e.end), all_day: Boolean(e.isAllDay), cancelled: Boolean(e.isCancelled),
    location: e.location?.displayName || undefined, organizer: who(e.organizer), is_organizer: Boolean(e.isOrganizer), my_response: e.responseStatus?.response,
    show_as: e.showAs, online_join_url: e.onlineMeeting?.joinUrl ?? undefined, attendees: (e.attendees ?? []).map((a: any) => ({ who: who(a), type: a.type, response: a.status?.response })),
    etag: e["@odata.etag"], link: e.webLink, ...(full ? { description: String(e.body?.content ?? "").slice(0, 4000) } : { preview: String(e.bodyPreview ?? "").slice(0, 200) }),
  };
}
const message = (m: any, body: number) => ({
  id: m.id, conversation_id: m.conversationId, subject: m.subject ?? "", from: who(m.from), to: (m.toRecipients ?? []).map(who), cc: (m.ccRecipients ?? []).map(who),
  received: m.receivedDateTime, is_read: m.isRead, has_attachments: m.hasAttachments, link: m.webLink,
  ...(body ? { body: String(m.body?.content ?? "").slice(0, body) } : { preview: String(m.bodyPreview ?? "").slice(0, 200) }),
});
const MSG = "id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,hasAttachments,webLink,bodyPreview";
const EVENT = "id,subject,start,end,isAllDay,isCancelled,location,organizer,isOrganizer,responseStatus,showAs,onlineMeeting,attendees,webLink,bodyPreview";
const file = (i: any) => ({ id: i.id, name: i.name, mime_type: i.file?.mimeType, folder: Boolean(i.folder), size: i.size, modified: i.lastModifiedDateTime, modified_by: i.lastModifiedBy?.user?.email ?? i.lastModifiedBy?.user?.displayName, path: i.parentReference?.path, link: i.webUrl });
const TEXTUAL = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-sh|javascript))/;

export function tools(o: { call: GraphCall; auth: Auth; state: State; fetchImpl?: typeof fetch }): Tool[] {
  const { call } = o;
  /** Every tool goes through this: signed in, and the scope it needs granted, else a sentence that says how to fix it. */
  const need = (scopes: string[][]) => {
    if (!o.auth.signedIn()) throw new Error("Microsoft 365 isn't connected yet: the owner connects it on the board (Settings, Connections)");
    const missing = scopes.find((group) => !granted(o.auth, group));
    if (missing) throw new Error(`The Microsoft 365 sign-in lacks ${missing[0]}: the owner reconnects it on the board and allows it`);
  };
  const tool = (name: string, description: string, scopes: string[][], properties: Args, required: string[], run: (a: Args) => Promise<unknown>, write = false): Tool => ({
    name, description, write, inputSchema: { type: "object", properties, required, additionalProperties: false },
    run: async (a) => { need(scopes); return run(a); },
  });
  const S = { type: "string" }, N = { type: "integer", minimum: 1 }, L = { type: "array", items: { type: "string" } };

  /** A new message, or a reply-all draft to `reply_to`, stamped with a recorded token so the feed knows it as the agent's own. */
  async function compose(a: Args) {
    const body = str(a.body, "body", 50_000);
    const token = randomBytes(18).toString("base64url");
    o.state.addToken(token);
    const headers = [{ name: SEND_HEADER, value: token }];
    // The recipients are always the call's own `to` and `cc`, a reply's too, so what the reviewer approves is who receives it.
    const to = emails(a.to, "to"), cc = emails(a.cc, "cc");
    if (!to.length) throw new Error("to names at least one address");
    const replyTo = opt(a.reply_to, "reply_to", 400);
    if (replyTo) return call(`/me/messages/${encodeURIComponent(replyTo)}/createReplyAll`, { method: "POST", body: { message: { toRecipients: recipients(to), ccRecipients: recipients(cc), internetMessageHeaders: headers }, comment: body } });
    return call("/me/messages", { method: "POST", body: { subject: opt(a.subject, "subject", 500) ?? "", body: { contentType: "Text", content: body }, toRecipients: recipients(to), ccRecipients: recipients(cc), internetMessageHeaders: headers } });
  }
  const composeProps = { to: L, cc: L, subject: S, body: S, reply_to: { type: "string", description: "a message id: reply in its conversation (Outlook keeps the subject); to and cc are still yours to give, usually its sender and recipients" } };

  return [
    tool("outlook_search", "Search the owner's Outlook mail (Graph $search over subject, body and people; empty query: the newest in a folder). Answers message ids, conversation ids and previews; read one with outlook_read_thread.", MAIL_READ,
      { query: S, folder: { type: "string", enum: ["inbox", "sentitems", "drafts", "archive"] }, max_results: N, cursor: S }, [], async (a) => {
        const n = count(a.max_results, 20, 50), cursor = cursorOf(a.cursor, "/me/messages?", "/me/mailFolders/"), q = opt(a.query, "query", 300);
        const r = await call(cursor ?? (q ? `/me/messages?$search=${encodeURIComponent(`"${q.replace(/"/g, "")}"`)}&$top=${n}&$select=${MSG}` : `/me/mailFolders/${typeof a.folder === "string" ? a.folder : "inbox"}/messages?$top=${n}&$orderby=receivedDateTime desc&$select=${MSG}`));
        return page(r, (r?.value ?? []).map((m: any) => message(m, 0)));
      }),
    tool("outlook_read_thread", "Read one Outlook conversation, oldest first, as text: pass conversation_id, or a message_id to read its conversation.", MAIL_READ,
      { conversation_id: S, message_id: S, offset: { type: "integer", minimum: 0 } }, [], async (a) => {
        let conv = opt(a.conversation_id, "conversation_id", 400);
        if (!conv) conv = (await call(`/me/messages/${encodeURIComponent(str(a.message_id, "message_id", 400))}?$select=conversationId`))?.conversationId;
        const r = await call(`/me/messages?$filter=${encodeURIComponent(`conversationId eq '${String(conv).replace(/'/g, "''")}'`)}&$top=200&$select=${MSG},body`);
        const list = ((r?.value ?? []) as any[]).sort((x, y) => String(x.receivedDateTime).localeCompare(String(y.receivedDateTime)));
        // One page within the reply budget: whole messages (each body capped), then the offset to pass back for the rest.
        const from = typeof a.offset === "number" ? a.offset : 0, out: unknown[] = [];
        let used = 0, i = from;
        for (; i < list.length; i++) {
          const m = message(list[i], 2500), n = JSON.stringify(m).length;
          if (out.length && used + n > REPLY_MAX) break;
          out.push(m);
          used += n;
        }
        return { conversation_id: conv, total: list.length, messages: out, ...(i < list.length ? { next_offset: i, more: "call again with this next_offset as offset" } : {}), ...(r?.["@odata.nextLink"] ? { note: "longer than 200 messages: the newest are not listed; search for them with outlook_search" } : {}) };
      }),
    tool("calendar_list_events", "The owner's Outlook calendar between two instants (recurring events expanded), times in UTC.", CAL_READ,
      { start: S, end: S, max_results: N, cursor: S }, ["start", "end"], async (a) => {
        const cursor = cursorOf(a.cursor, "/me/calendarView?");
        const r = await call(cursor ?? `/me/calendarView?startDateTime=${encodeURIComponent(instant(a.start, "start"))}&endDateTime=${encodeURIComponent(instant(a.end, "end"))}&$top=${count(a.max_results, 50, 100)}&$orderby=start/dateTime&$select=${EVENT}`);
        return page(r, (r?.value ?? []).map((e: any) => event(e)));
      }),
    tool("calendar_get_event", "One Outlook calendar event by id, with its description and etag (what calendar_update_event's etag takes).", CAL_READ,
      { id: S }, ["id"], async (a) => event(await call(`/me/events/${encodeURIComponent(str(a.id, "id", 400))}?$select=${EVENT},body`), true)),
    tool("onedrive_search", "Search the owner's OneDrive (names and content).", FILES,
      { query: S, max_results: N, cursor: S }, ["query"], async (a) => {
        const cursor = cursorOf(a.cursor, "/me/drive/root/search(");
        const r = await call(cursor ?? `/me/drive/root/search(q='${encodeURIComponent(str(a.query, "query", 300).replace(/'/g, "''"))}')?$top=${count(a.max_results, 20, 50)}`);
        return page(r, (r?.value ?? []).map(file));
      }),
    tool("onedrive_read_file", "One OneDrive file: its details, and its text when it is a text format (Word, Excel and PowerPoint files answer their link; open them there). Pages with offset.", FILES,
      { id: S, offset: { type: "integer", minimum: 0 } }, ["id"], async (a) => {
        const item = await call(`/me/drive/items/${encodeURIComponent(str(a.id, "id", 400))}`);
        const out = file(item);
        const download = item?.["@microsoft.graph.downloadUrl"];
        if (!TEXTUAL.test(String(item?.file?.mimeType ?? "")) || typeof download !== "string" || !download.startsWith("https://")) return out;
        if (Number(item.size) > READ_MAX) return { ...out, note: `over ${READ_MAX / 1_000_000} MB: open it from its link` };
        // A pre-authenticated, short-lived link: fetched without the Graph token.
        const res = await (o.fetchImpl ?? fetch)(download, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`OneDrive's download answered ${res.status}: try again`);
        const text = await res.text();
        const at = typeof a.offset === "number" ? a.offset : 0, part = text.slice(at, at + REPLY_MAX);
        return { ...out, text: part, ...(at + part.length < text.length ? { next_offset: at + part.length } : {}) };
      }),
    tool("outlook_send", "Send an email as the owner from Outlook: a new message (to, cc, subject, body), or a reply in a conversation (reply_to a message id, with to and cc). Plain text body.", MAIL_SEND,
      composeProps, ["to", "body"], async (a) => {
        const draft = await compose(a);
        await call(`/me/messages/${encodeURIComponent(draft.id)}/send`, { method: "POST" });
        return { sent: true };
      }, true),
    tool("outlook_draft", "Save an email draft in the owner's Outlook (same fields as outlook_send) for the owner to finish and send.", MAIL_WRITE,
      composeProps, ["to", "body"], async (a) => { const d = await compose(a); return { draft_id: d.id, link: d.webLink }; }, true),
    tool("calendar_create_event", "Create an event on the owner's Outlook calendar (attendees get invitations). request_key makes a retry create it once.", CAL_WRITE,
      { subject: S, start: S, end: S, attendees: L, description: S, location: S, online_meeting: { type: "boolean" }, request_key: S }, ["subject", "start", "end"], async (a) => {
        const key = opt(a.request_key, "request_key", 200);
        const e = await call("/me/events", { method: "POST", body: {
          subject: str(a.subject, "subject", 500), start: { dateTime: instant(a.start, "start").replace(/Z$/, ""), timeZone: "UTC" }, end: { dateTime: instant(a.end, "end").replace(/Z$/, ""), timeZone: "UTC" },
          attendees: emails(a.attendees, "attendees").map((address) => ({ emailAddress: { address }, type: "required" })),
          ...(opt(a.description, "description") ? { body: { contentType: "Text", content: a.description } } : {}),
          ...(opt(a.location, "location", 500) ? { location: { displayName: a.location } } : {}),
          ...(a.online_meeting === true ? { isOnlineMeeting: true } : {}),
          ...(key ? { transactionId: key } : {}),
        } });
        return event(e);
      }, true),
    tool("calendar_update_event", "Change an Outlook event: any of subject, start, end, attendees (replaces the list), description, location. Pass the etag calendar_get_event gave to refuse a change made meanwhile.", CAL_WRITE,
      { id: S, etag: S, subject: S, start: S, end: S, attendees: L, description: S, location: S }, ["id"], async (a) => {
        const patch = {
          ...(a.subject !== undefined ? { subject: str(a.subject, "subject", 500) } : {}),
          ...(a.start !== undefined ? { start: { dateTime: instant(a.start, "start").replace(/Z$/, ""), timeZone: "UTC" } } : {}),
          ...(a.end !== undefined ? { end: { dateTime: instant(a.end, "end").replace(/Z$/, ""), timeZone: "UTC" } } : {}),
          ...(a.attendees !== undefined ? { attendees: emails(a.attendees, "attendees").map((address) => ({ emailAddress: { address }, type: "required" })) } : {}),
          ...(a.description !== undefined ? { body: { contentType: "Text", content: String(a.description) } } : {}),
          ...(a.location !== undefined ? { location: { displayName: String(a.location) } } : {}),
        };
        if (!Object.keys(patch).length) throw new Error("name at least one field to change");
        const id = encodeURIComponent(str(a.id, "id", 400));
        // An online meeting's join details live in its body: replacing the body would turn the meeting off (Graph's event update notes).
        if (a.description !== undefined && (await call(`/me/events/${id}?$select=isOnlineMeeting`))?.isOnlineMeeting) throw new Error("the description of an online meeting can't be changed here: it holds the join details");
        const etag = opt(a.etag, "etag", 200);
        return event(await call(`/me/events/${id}`, { method: "PATCH", body: patch, ...(etag ? { headers: { "if-match": etag } } : {}) }));
      }, true),
    tool("calendar_delete_event", "Delete an event from the owner's Outlook calendar; when the owner organizes it, Outlook sends the attendees a cancellation.", CAL_WRITE,
      { id: S }, ["id"], async (a) => { await call(`/me/events/${encodeURIComponent(str(a.id, "id", 400))}`, { method: "DELETE" }); return { deleted: true }; }, true),
    tool("calendar_respond", "Accept, tentatively accept or decline an Outlook invitation as the owner, with an optional note to the organizer.", CAL_WRITE,
      { id: S, response: { type: "string", enum: ["accept", "tentative", "decline"] }, comment: S }, ["id", "response"], async (a) => {
        const verb = { accept: "accept", tentative: "tentativelyAccept", decline: "decline" }[String(a.response)];
        if (!verb) throw new Error("response is accept, tentative or decline");
        await call(`/me/events/${encodeURIComponent(str(a.id, "id", 400))}/${verb}`, { method: "POST", body: { comment: opt(a.comment, "comment", 2000) ?? "", sendResponse: true } });
        return { responded: a.response };
      }, true),
  ];
}
