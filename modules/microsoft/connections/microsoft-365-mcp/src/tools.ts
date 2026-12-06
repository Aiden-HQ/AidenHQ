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
/**
 * A page cursor: opaque, naming the tool that issued it, the Graph address of the page and how many of its items were already
 * answered. It is followed only by that tool and only to its own Graph path (checked after URL normalisation), so a cursor
 * never reaches another tool's data.
 */
type Cursor = { t: string; u: string; s: number };
const encode = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decode(v: unknown, tool: string, path: RegExp): Cursor | undefined {
  const raw = opt(v, "cursor", 6000);
  if (!raw) return undefined;
  let c: Cursor;
  try { c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Cursor; } catch { throw new Error("cursor is the next_cursor a previous answer of this tool gave"); }
  const u = URL.canParse(c?.u) ? new URL(c.u) : undefined;
  if (c?.t !== tool || !u || u.origin !== new URL(GRAPH).origin || !path.test(u.pathname) || /%2e/i.test(c.u) || !Number.isInteger(c.s) || c.s < 0) throw new Error("cursor is the next_cursor a previous answer of this tool gave");
  return c;
}

// Each tool's needs: every group must hold one of its scopes.
const MAIL_READ = [["Mail.ReadWrite", "Mail.Read"]], MAIL_WRITE = [["Mail.ReadWrite"]], MAIL_SEND = [["Mail.ReadWrite"], ["Mail.Send"]];
const CAL_READ = [["Calendars.ReadWrite", "Calendars.Read"]], CAL_WRITE = [["Calendars.ReadWrite"]], FILES = [["Files.Read", "Files.Read.All", "Files.ReadWrite"]];

const address = (a: any) => String(a?.emailAddress?.address ?? "").toLowerCase();
function invitees(list: any[]) {
  // A room (type resource) stays in attendees, so an update that copies the lists keeps it booked.
  const people = list.filter((a) => address(a));
  return {
    attendees: people.filter((a) => a.type !== "optional").map(address),
    optional_attendees: people.filter((a) => a.type === "optional").map(address),
    responses: people.map((a) => ({ who: who(a), response: a.status?.response })),
  };
}
function event(e: any, full = false) {
  return {
    id: e.id, subject: e.subject ?? "", start: utc(e.start), end: utc(e.end), all_day: Boolean(e.isAllDay), cancelled: Boolean(e.isCancelled),
    location: e.location?.displayName || undefined, organizer: who(e.organizer), is_organizer: Boolean(e.isOrganizer), my_response: e.responseStatus?.response,
    show_as: e.showAs, online_join_url: e.onlineMeeting?.joinUrl ?? undefined,
    // The invitees as calendar_update_event takes them (two address lists), and each one's answer.
    ...invitees(e.attendees ?? []),
    etag: e["@odata.etag"], link: e.webLink, ...(full ? { description: String(e.body?.content ?? "").slice(0, 4000) } : { preview: String(e.bodyPreview ?? "").slice(0, 200) }),
  };
}
const message = (m: any, body: number) => {
  const text = String(m.body?.content ?? "");
  return {
    id: m.id, conversation_id: m.conversationId, subject: m.subject ?? "", from: who(m.from), to: (m.toRecipients ?? []).map(who), cc: (m.ccRecipients ?? []).map(who),
    received: m.receivedDateTime, is_read: m.isRead, has_attachments: m.hasAttachments, link: m.webLink,
    ...(body ? { body: text.slice(0, body), ...(text.length > body ? { body_truncated: true, rest: "read the rest with this message_id and body_offset" } : {}) } : { preview: String(m.bodyPreview ?? "").slice(0, 200) }),
  };
};
const MSG = "id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,hasAttachments,webLink,bodyPreview";
const EVENT = "id,subject,start,end,isAllDay,isCancelled,location,organizer,isOrganizer,responseStatus,showAs,onlineMeeting,attendees,webLink,bodyPreview";
const file = (i: any) => ({ id: i.id, name: i.name, mime_type: i.file?.mimeType, folder: Boolean(i.folder), size: i.size, modified: i.lastModifiedDateTime, modified_by: i.lastModifiedBy?.user?.email ?? i.lastModifiedBy?.user?.displayName, path: i.parentReference?.path, link: i.webUrl });
const TEXTUAL = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|x-sh|javascript))/;
const BODY_MAX = 2500;
const attendees = (a: Args) => [
  ...emails(a.attendees, "attendees").map((address) => ({ emailAddress: { address }, type: "required" })),
  ...emails(a.optional_attendees, "optional_attendees").map((address) => ({ emailAddress: { address }, type: "optional" })),
];

export function tools(o: { call: GraphCall; auth: Auth; state: State; fetchImpl?: typeof fetch }): Tool[] {
  const { call } = o;
  /** Every tool goes through this: signed in, and the scope it needs granted, else a sentence that says how to fix it. */
  const need = (scopes: string[][]) => {
    if (!o.auth.signedIn()) throw new Error("Microsoft 365 isn't connected yet: the owner connects it on the board (Settings, Connections)");
    const missing = scopes.find((group) => !granted(o.auth, group));
    if (missing) throw new Error(`The Microsoft 365 sign-in lacks ${missing[0]}: the owner reconnects it on the board and allows it`);
  };
  /** The connected mailbox's address, read once per sign-in: every read answers it, and every write names it. */
  let me: { n: number; address: Promise<string> } | undefined;
  const account = () => {
    const n = o.auth.signInCount?.() ?? 0;
    if (me?.n !== n) {
      const address = call("/me?$select=mail,userPrincipalName").then((r) => String(r?.mail || r?.userPrincipalName || "").toLowerCase());
      address.catch(() => { if (me?.address === address) me = undefined; }); // ignore: a failed read is asked again on the next call
      me = { n, address };
    }
    return me.address;
  };
  type Def = { name: string; description: string; scopes: string[][]; properties: Args; required?: string[]; write?: boolean; run: (a: Args) => Promise<unknown> };
  const tool = (d: Def): Tool => ({
    name: d.name, description: d.description, write: d.write ?? false,
    inputSchema: { type: "object", properties: d.write ? { ...d.properties, account: { type: "string", description: "the connected mailbox's address, as the reads answer it" } } : d.properties, required: d.write ? [...(d.required ?? []), "account"] : (d.required ?? []), additionalProperties: false },
    run: async (a) => {
      need(d.scopes);
      // A write approved for one mailbox never runs on another: the owner may have reconnected a different account meanwhile.
      if (d.write && str(a.account, "account", 320).toLowerCase() !== (await account())) throw new Error(`Refused: this write is for ${String(a.account)}, and Microsoft 365 is now connected as ${await account()}`);
      const out = await d.run(a);
      return d.write ? out : { account: await account(), ...(out as object) };
    },
  });
  /** One page of a Graph list within the reply budget; what Graph listed beyond it, or its next page, is the next cursor. */
  async function list(name: string, path: RegExp, first: string | undefined, a: Args, map: (x: any) => unknown) {
    const c = decode(a.cursor, name, path);
    const url = c?.u ?? first!;
    const r = await call(url);
    const all = ((r?.value ?? []) as any[]).map(map);
    const items: unknown[] = [];
    let used = 0, i = c?.s ?? 0;
    for (; i < all.length; i++) {
      const n = JSON.stringify(all[i]).length;
      if (items.length && used + n > REPLY_MAX) break;
      items.push(all[i]);
      used += n;
    }
    const next = i < all.length ? { t: name, u: url.startsWith("https://") ? url : `${GRAPH}${url}`, s: i } : r?.["@odata.nextLink"] ? { t: name, u: r["@odata.nextLink"], s: 0 } : undefined;
    return { items, ...(next ? { next_cursor: encode(next), more: "call again with this next_cursor as cursor" } : {}) };
  }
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

  const FOLDER = ["inbox", "sentitems", "drafts", "archive"];
  return [
    tool({ name: "outlook_search", description: "Search the owner's Outlook mail (Graph $search over subject, body and people; empty query: the newest in a folder). Answers message ids, conversation ids and previews; read one with outlook_read_thread.", scopes: MAIL_READ,
      properties: { query: S, folder: { type: "string", enum: FOLDER }, max_results: N, cursor: S }, run: async (a) => {
        const n = count(a.max_results, 20, 50), q = opt(a.query, "query", 300), folder = a.folder ?? "inbox";
        if (typeof folder !== "string" || !FOLDER.includes(folder)) throw new Error(`folder is one of ${FOLDER.join(", ")}`);
        return list("outlook_search", /^\/v1\.0\/me\/(messages|mailFolders\/(inbox|sentitems|drafts|archive)\/messages)$/, a.cursor ? undefined : q ? `/me/messages?$search=${encodeURIComponent(`"${q.replace(/"/g, "")}"`)}&$top=${n}&$select=${MSG}` : `/me/mailFolders/${folder}/messages?$top=${n}&$orderby=receivedDateTime desc&$select=${MSG}`, a, (m) => message(m, 0));
      } }),
    tool({ name: "outlook_read_thread", description: "Read one Outlook conversation, oldest first, as text: pass conversation_id, or a message_id to read its conversation. A long body says body_truncated: pass that message_id and body_offset for the rest.", scopes: MAIL_READ,
      properties: { conversation_id: S, message_id: S, offset: { type: "integer", minimum: 0 }, body_offset: { type: "integer", minimum: 0 } }, run: async (a) => {
        if (typeof a.body_offset === "number") {
          const m = await call(`/me/messages/${encodeURIComponent(str(a.message_id, "message_id", 400))}?$select=id,body`);
          const text = String(m?.body?.content ?? ""), part = text.slice(a.body_offset, a.body_offset + REPLY_MAX);
          return { message_id: m?.id, body: part, ...(a.body_offset + part.length < text.length ? { next_body_offset: a.body_offset + part.length } : {}) };
        }
        let conv = opt(a.conversation_id, "conversation_id", 400);
        if (!conv) conv = (await call(`/me/messages/${encodeURIComponent(str(a.message_id, "message_id", 400))}?$select=conversationId`))?.conversationId;
        const r = await call(`/me/messages?$filter=${encodeURIComponent(`conversationId eq '${String(conv).replace(/'/g, "''")}'`)}&$top=200&$select=${MSG},body`);
        const msgs = ((r?.value ?? []) as any[]).sort((x, y) => String(x.receivedDateTime).localeCompare(String(y.receivedDateTime)));
        // One page within the reply budget: whole messages (each body capped), then the offset to pass back for the rest.
        const from = typeof a.offset === "number" ? a.offset : 0, out: unknown[] = [];
        let used = 0, i = from;
        for (; i < msgs.length; i++) {
          const m = message(msgs[i], BODY_MAX), n = JSON.stringify(m).length;
          if (out.length && used + n > REPLY_MAX) break;
          out.push(m);
          used += n;
        }
        return { conversation_id: conv, total: msgs.length, messages: out, ...(i < msgs.length ? { next_offset: i, more: "call again with this next_offset as offset" } : {}), ...(r?.["@odata.nextLink"] ? { note: "longer than 200 messages: the newest are not listed; search for them with outlook_search" } : {}) };
      } }),
    tool({ name: "calendar_list_events", description: "The owner's Outlook calendar between two instants (recurring events expanded), times in UTC.", scopes: CAL_READ,
      properties: { start: S, end: S, max_results: N, cursor: S }, required: ["start", "end"], run: async (a) =>
        list("calendar_list_events", /^\/v1\.0\/me\/calendarView$/, a.cursor ? undefined : `/me/calendarView?startDateTime=${encodeURIComponent(instant(a.start, "start"))}&endDateTime=${encodeURIComponent(instant(a.end, "end"))}&$top=${count(a.max_results, 50, 100)}&$orderby=start/dateTime&$select=${EVENT}`, a, (e) => event(e)) }),
    tool({ name: "calendar_get_event", description: "One Outlook calendar event by id, with its description and etag (what calendar_update_event's etag takes).", scopes: CAL_READ,
      properties: { id: S }, required: ["id"], run: async (a) => event(await call(`/me/events/${encodeURIComponent(str(a.id, "id", 400))}?$select=${EVENT},body`), true) }),
    tool({ name: "onedrive_search", description: "Search the owner's OneDrive (names and content).", scopes: FILES,
      properties: { query: S, max_results: N, cursor: S }, required: ["query"], run: async (a) =>
        list("onedrive_search", /^\/v1\.0\/me\/drive\/root\/search\(q='[^/]*'\)$/, a.cursor ? undefined : `/me/drive/root/search(q='${encodeURIComponent(str(a.query, "query", 300).replace(/'/g, "''"))}')?$top=${count(a.max_results, 20, 50)}`, a, file) }),
    tool({ name: "onedrive_read_file", description: "One OneDrive file: its details, and its text when it is a text format (Word, Excel and PowerPoint files answer their link; open them there). Pages with offset.", scopes: FILES,
      properties: { id: S, offset: { type: "integer", minimum: 0 } }, required: ["id"], run: async (a) => {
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
      } }),
    tool({ name: "outlook_send", description: "Send an email as the owner from Outlook: a new message (to, cc, subject, body), or a reply in a conversation (reply_to a message id, with to and cc). Plain text body.", scopes: MAIL_SEND,
      properties: composeProps, required: ["to", "body"], write: true, run: async (a) => {
        const draft = await compose(a);
        await call(`/me/messages/${encodeURIComponent(draft.id)}/send`, { method: "POST" });
        return { sent: true };
      } }),
    tool({ name: "outlook_draft", description: "Save an email draft in the owner's Outlook (same fields as outlook_send) for the owner to finish and send.", scopes: MAIL_WRITE,
      properties: composeProps, required: ["to", "body"], write: true, run: async (a) => { const d = await compose(a); return { draft_id: d.id, link: d.webLink }; } }),
    tool({ name: "calendar_create_event", description: "Create an event on the owner's Outlook calendar (attendees and optional_attendees get invitations). request_key makes a retry create it once.", scopes: CAL_WRITE,
      properties: { subject: S, start: S, end: S, attendees: L, optional_attendees: L, description: S, location: S, online_meeting: { type: "boolean" }, request_key: S }, required: ["subject", "start", "end"], write: true, run: async (a) => {
        const key = opt(a.request_key, "request_key", 200);
        const e = await call("/me/events", { method: "POST", body: {
          subject: str(a.subject, "subject", 500), start: { dateTime: instant(a.start, "start").replace(/Z$/, ""), timeZone: "UTC" }, end: { dateTime: instant(a.end, "end").replace(/Z$/, ""), timeZone: "UTC" },
          attendees: attendees(a),
          ...(opt(a.description, "description") ? { body: { contentType: "Text", content: a.description } } : {}),
          ...(opt(a.location, "location", 500) ? { location: { displayName: a.location } } : {}),
          ...(a.online_meeting === true ? { isOnlineMeeting: true } : {}),
          ...(key ? { transactionId: key } : {}),
        } });
        return event(e);
      } }),
    tool({ name: "calendar_update_event", description: "Change an Outlook event: any of subject, start, end, attendees and optional_attendees (both, together replacing the list), description, location. Pass the etag calendar_get_event gave to refuse a change made meanwhile.", scopes: CAL_WRITE,
      properties: { id: S, etag: S, subject: S, start: S, end: S, attendees: L, optional_attendees: L, description: S, location: S }, required: ["id"], write: true, run: async (a) => {
        // Together the two lists replace the event's: one alone would silently drop everyone in the other.
        if ((a.attendees === undefined) !== (a.optional_attendees === undefined)) throw new Error("pass both attendees and optional_attendees (an empty list for none): together they replace the event's invitees");
        const patch = {
          ...(a.subject !== undefined ? { subject: str(a.subject, "subject", 500) } : {}),
          ...(a.start !== undefined ? { start: { dateTime: instant(a.start, "start").replace(/Z$/, ""), timeZone: "UTC" } } : {}),
          ...(a.end !== undefined ? { end: { dateTime: instant(a.end, "end").replace(/Z$/, ""), timeZone: "UTC" } } : {}),
          ...(a.attendees !== undefined || a.optional_attendees !== undefined ? { attendees: attendees(a) } : {}),
          ...(a.description !== undefined ? { body: { contentType: "Text", content: String(a.description) } } : {}),
          ...(a.location !== undefined ? { location: { displayName: String(a.location) } } : {}),
        };
        if (!Object.keys(patch).length) throw new Error("name at least one field to change");
        const id = encodeURIComponent(str(a.id, "id", 400));
        // An online meeting's join details live in its body: replacing the body would turn the meeting off (Graph's event update notes).
        if (a.description !== undefined && (await call(`/me/events/${id}?$select=isOnlineMeeting`))?.isOnlineMeeting) throw new Error("the description of an online meeting can't be changed here: it holds the join details");
        const etag = opt(a.etag, "etag", 200);
        return event(await call(`/me/events/${id}`, { method: "PATCH", body: patch, ...(etag ? { headers: { "if-match": etag } } : {}) }));
      } }),
    tool({ name: "calendar_delete_event", description: "Delete an event from the owner's Outlook calendar; when the owner organizes it, Outlook sends the attendees a cancellation.", scopes: CAL_WRITE,
      properties: { id: S }, required: ["id"], write: true, run: async (a) => { await call(`/me/events/${encodeURIComponent(str(a.id, "id", 400))}`, { method: "DELETE" }); return { deleted: true }; } }),
    tool({ name: "calendar_respond", description: "Accept, tentatively accept or decline an Outlook invitation as the owner, with an optional note to the organizer.", scopes: CAL_WRITE,
      properties: { id: S, response: { type: "string", enum: ["accept", "tentative", "decline"] }, comment: S }, required: ["id", "response"], write: true, run: async (a) => {
        const verb = { accept: "accept", tentative: "tentativelyAccept", decline: "decline" }[String(a.response)];
        if (!verb) throw new Error("response is accept, tentative or decline");
        await call(`/me/events/${encodeURIComponent(str(a.id, "id", 400))}/${verb}`, { method: "POST", body: { comment: opt(a.comment, "comment", 2000) ?? "", sendResponse: true } });
        return { responded: a.response };
      } }),
  ];
}
