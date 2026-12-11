import { createHash } from "node:crypto";
import { z, type PlanResult } from "@aidenhq/core-sdk";
import { Refused, request, type Graph } from "./graph.ts";
import { DESCRIPTION_MAX } from "./reads.ts";
import { SEND_HEADER } from "./source.ts";

// The microsoft_365 writes as plans: each decides here, at intent time, the Graph requests the kernel checks against the
// signed arguments (the manifest's `verify`) and then sends itself. Ported from the legacy service's tools.ts.

// Mail an agent sent carries the send header, so the mail source knows the owner's Sent Items entry as the agent's words.

const emails = z.array(z.email().max(320)).max(100);
const id = z.string().min(1).max(400);
const time = z.string().max(40).refine((s) => /(Z|[+-]\d\d:\d\d)$/.test(s) && !Number.isNaN(Date.parse(s)), "an ISO 8601 instant with Z or an offset");
const utc = (s: string) => ({ dateTime: new Date(s).toISOString().replace(/\.\d+Z$/, ""), timeZone: "UTC" });
const recipients = (list: string[] | undefined) => (list ?? []).map((address) => ({ emailAddress: { address } }));
const attendees = (required: string[] | undefined, optional: string[] | undefined, rooms: string[] | undefined) => [
  ...(required ?? []).map((address) => ({ emailAddress: { address }, type: "required" })),
  ...(optional ?? []).map((address) => ({ emailAddress: { address }, type: "optional" })),
  ...(rooms ?? []).map((address) => ({ emailAddress: { address }, type: "resource" })),
];

const compose = z.object({
  to: emails.min(1),
  cc: emails.optional(),
  subject: z.string().max(500).optional(),
  body: z.string().min(1).max(50_000),
  reply_to: id.optional().describe("a message id: reply in its conversation (Outlook keeps the subject); to and cc are still yours to give, usually its sender and recipients"),
});
type Compose = z.infer<typeof compose>;
// The recipients are always the call's own `to` and `cc`, a reply's too, so what the reviewer approves is who receives it:
// the Cc is always named (empty when none), since Graph's reply-all fills an omitted one from the original message.
const message = (a: Compose, header: boolean) => ({
  ...(a.reply_to ? {} : { subject: a.subject ?? "" }),
  body: { contentType: "Text", content: a.body },
  toRecipients: recipients(a.to),
  ccRecipients: recipients(a.cc),
  ...(header ? { internetMessageHeaders: [{ name: SEND_HEADER, value: createHash("sha256").update(JSON.stringify([a.reply_to, a.to, a.cc, a.subject, a.body])).digest("hex").slice(0, 32) }] } : {}),
});

export type Write = { description: string; input: z.ZodType; plan(a: unknown, g: Graph): Promise<PlanResult> };
const write = <S extends z.ZodType>(description: string, input: S, plan: (a: z.infer<S>, g: Graph) => Promise<PlanResult> | PlanResult): Write => ({ description, input, plan: async (a, g) => plan(input.parse(a), g) });

const Online = z.object({ isOnlineMeeting: z.boolean().optional(), "@odata.etag": z.string().optional(), body: z.object({ content: z.string().optional() }).loose().optional() }).loose();

export const writes: Record<string, Write> = {
  outlook_send: write(
    "Send an email as the owner from Outlook: a new message (to, cc, subject, body), or a reply in a conversation (reply_to a message id, with to and cc). Plain text body.",
    compose,
    // A new message goes out in one call; a reply-all keeps the conversation and carries the same message fields.
    (a) => ({
      requests: [
        a.reply_to
          ? request("POST", `/me/messages/${encodeURIComponent(a.reply_to)}/replyAll`, { body: { message: message(a, true) } })
          : request("POST", "/me/sendMail", { body: { message: message(a, true), saveToSentItems: true } }),
      ],
    }),
  ),
  outlook_draft: write(
    "Save an email draft in the owner's Outlook (same fields as outlook_send) for the owner to finish and send.",
    compose,
    (a) => ({
      requests: [a.reply_to ? request("POST", `/me/messages/${encodeURIComponent(a.reply_to)}/createReplyAll`, { body: { message: message(a, false) } }) : request("POST", "/me/messages", { body: message(a, false) })],
    }),
  ),
  calendar_create_event: write(
    "Create an event on the owner's Outlook calendar (attendees and optional_attendees get invitations; rooms are booked). request_key makes a retry create it once.",
    z.object({ subject: z.string().min(1).max(500), start: time, end: time, attendees: emails.optional(), optional_attendees: emails.optional(), rooms: emails.optional(), description: z.string().min(1).max(9000).optional(), location: z.string().max(500).optional(), online_meeting: z.boolean().optional(), request_key: z.string().max(200).optional() }),
    (a) => ({
      requests: [
        request("POST", "/me/events", {
          body: {
            subject: a.subject, start: utc(a.start), end: utc(a.end),
            ...(a.description !== undefined ? { body: { contentType: "Text", content: a.description } } : {}),
            ...(a.location ? { location: { displayName: a.location } } : {}),
            attendees: attendees(a.attendees, a.optional_attendees, a.rooms),
            ...(a.online_meeting ? { isOnlineMeeting: true, onlineMeetingProvider: "teamsForBusiness" } : {}),
            ...(a.request_key ? { transactionId: a.request_key } : {}),
          },
        }),
      ],
    }),
  ),
  calendar_update_event: write(
    "Change an Outlook event: any of subject, start, end, attendees, optional_attendees and rooms (all three, together replacing the invitees), description, location. Pass the etag calendar_get_event gave to refuse a change made meanwhile.",
    z.object({ id, etag: z.string().max(200).optional(), subject: z.string().min(1).max(500).optional(), start: time.optional(), end: time.optional(), attendees: emails.optional(), optional_attendees: emails.optional(), rooms: emails.optional(), description: z.string().min(1).max(9000).optional(), location: z.string().max(500).optional() }),
    async (a, g) => {
      const lists = [a.attendees, a.optional_attendees, a.rooms].filter((l) => l !== undefined).length;
      if (lists !== 0 && lists !== 3) throw new Refused("attendees, optional_attendees and rooms replace the invitees together: pass all three (an empty list for none)");
      // The description of an online meeting holds the join details, and one longer than a read page can't have been read
      // whole. The change is bound to the version checked here, so an event changed meanwhile is refused, not overwritten.
      let etag = a.etag;
      if (a.description !== undefined) {
        const now = await g.get(Online, `/me/events/${encodeURIComponent(a.id)}?$select=isOnlineMeeting,body`);
        if (now.isOnlineMeeting) throw new Refused("the description of an online meeting can't be changed here: it holds the join details");
        if ((now.body?.content ?? "").length > DESCRIPTION_MAX) throw new Refused(`this event's description is longer than ${DESCRIPTION_MAX} characters, so it can't be replaced here without losing text: the owner edits it in Outlook`);
        etag ??= now["@odata.etag"];
      }
      const body = {
        ...(a.subject !== undefined ? { subject: a.subject } : {}),
        ...(a.start !== undefined ? { start: utc(a.start) } : {}),
        ...(a.end !== undefined ? { end: utc(a.end) } : {}),
        ...(a.description !== undefined ? { body: { contentType: "Text", content: a.description } } : {}),
        ...(a.location !== undefined ? { location: { displayName: a.location } } : {}),
        ...(a.attendees !== undefined ? { attendees: attendees(a.attendees, a.optional_attendees, a.rooms) } : {}),
      };
      if (!Object.keys(body).length) throw new Refused("nothing to change: pass at least one field");
      return { requests: [request("PATCH", `/me/events/${encodeURIComponent(a.id)}`, { body, ...(etag ? { headers: { "if-match": etag } } : {}) })] };
    },
  ),
  calendar_delete_event: write(
    "Delete an event from the owner's Outlook calendar; when the owner organizes it, Outlook sends the attendees a cancellation.",
    z.object({ id }),
    (a) => ({ requests: [request("DELETE", `/me/events/${encodeURIComponent(a.id)}`)] }),
  ),
  calendar_respond: write(
    "Accept, tentatively accept or decline an Outlook invitation as the owner, with an optional note to the organizer.",
    z.object({ id, response: z.enum(["accept", "tentative", "decline"]), comment: z.string().min(1).max(2000).optional() }),
    (a) => {
      const verb = { accept: "accept", tentative: "tentativelyAccept", decline: "decline" }[a.response];
      return { requests: [request("POST", `/me/events/${encodeURIComponent(a.id)}/${verb}`, { body: { ...(a.comment !== undefined ? { comment: a.comment } : {}), sendResponse: true } })] };
    },
  ),
};
