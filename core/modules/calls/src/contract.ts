// The Meet service's private API: the module's worker and the service both use exactly this. Every name and text in it comes from
// a web page or from people in a call: untrusted, and never proof of who someone is.
import { z } from "zod";

const Id = z.string().min(1).max(200);
const Text = z.string().regex(/\S/);

/** `introducing`: in the call, where the chat did not take the notice. Nothing is read until POST /say has said what it is aloud. */
export const CallState = z.enum(["idle", "signing_in", "joining", "waiting", "introducing", "in_call", "leaving"]);
export const Reason = z.enum([
  /** Google itself turned the attempt down ("You can't join this video call", a wrong code). */
  "refused",
  /** The host said no, or nobody answered in time. */
  "not_admitted",
  "bot_check", "signed_out", "removed", "ended", "left", "asked_to_leave",
  /** It could say what it is neither in the chat nor aloud. */
  "unheard",
  /** The connection or the page went away in mid-call. */
  "lost",
  /** The page is not one this service knows: Google changed it, or it shows something new. */
  "page_changed",
  /** The browser or the sound server ended or did not start. */
  "crashed",
]);

/** `ref` is Meet's id for one device in this call, given only where the page itself ties it to this line or person, never by the name. */
export const Person = z.strictObject({
  ref: z.string().max(300).optional(),
  name: z.string().max(200),
  /** In a list of people: the picture of their Google account, one that no other account has. */
  photo: z.string().max(500).optional(),
});

/** GET /status */
export const Status = z.strictObject({
  state: CallState,
  /** null: not known, because the saved sign-in could not be read. */
  signed_in: z.boolean().nullable(),
  /** The signed-in account's own address, when Google's account page gave it. */
  address: z.email().optional(),
  call: z.strictObject({ id: Id, since: z.iso.datetime(), captions: z.boolean(), chat: z.boolean() }).optional(),
});

export const MEET_URL = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[?#].*)?$/;
/**
 * POST /join: 202, or 409 when busy. `name` is what people call the agent, for "<name>, leave". `again`: it was in this call a moment
 * ago and has said what it is, so nothing is said on the way in.
 */
export const JoinRequest = z.strictObject({ id: Id, url: z.string().regex(MEET_URL), notice: Text.max(2_000), name: z.string().min(1).max(60).default("Aiden"), again: z.literal(true).optional() });
/** POST /signin. `url`: opens this call instead of Google's sign-in, for a person to do a check themselves; closed by /signin/done. */
export const SignInRequest = z.strictObject({ url: z.string().regex(MEET_URL).optional() });
/** POST /press: one of the buttons the last `stuck` listed. */
export const PressRequest = z.strictObject({ id: Id, button: z.string().min(1).max(200) });
export const PressReply = z.strictObject({ pressed: z.boolean() });
/** POST /leave */
export const LeaveRequest = z.strictObject({ id: Id });

/**
 * POST /chat. A `key` sends once: a repeat answers with the first outcome. `unknown`: it was sent and never showed. `refused`: Meet
 * delivers no messages from this account here (it is outside the host's organisation).
 */
export const ChatRequest = z.strictObject({ id: Id, key: Id, text: Text.max(5_000) });
export const ChatReply = z.strictObject({ result: z.enum(["sent", "not_sent", "unknown"]), reason: z.enum(["not_in_call", "chat_off", "refused", "too_long", "page_changed", "not_shown"]).optional() });

/** POST /say?id=&key=&speed=, a 16-bit PCM WAV as the body. `on`: the next sentence of the one before, so talk since then ends it. */
export const SAY_MAX_BYTES = 6 * 1024 * 1024;
export const SayQuery = z.strictObject({ id: Id, key: Id, on: z.literal("1").optional(), /** Times as fast as it was made, at the same pitch. */ speed: z.coerce.number().min(1).max(2).default(1) });
export const SayReply = z.strictObject({ result: z.enum(["spoken", "interrupted", "not_started"]), reason: z.enum(["not_in_call", "others_talking", "muted", "bad_audio", "call_over"]).optional() });

const at = { n: z.number().int().positive(), call: Id.optional() };
export const CallEvent = z.discriminatedUnion("type", [
  z.strictObject({ ...at, type: z.literal("state"), state: CallState, reason: Reason.optional() }),
  /** A line may come again, revised, until `final`. */
  z.strictObject({ ...at, type: z.literal("caption"), line: z.string(), person: Person, text: z.string(), final: z.boolean() }),
  z.strictObject({ ...at, type: z.literal("chat"), message: z.string(), person: Person, text: z.string() }),
  /** On the way in, a page the service does not know has stood for 5 s: its words, and the buttons POST /press may be asked for. */
  z.strictObject({ ...at, type: z.literal("stuck"), text: z.string(), buttons: z.array(z.string()) }),
  /** Captions have not been on for 20 s, so nothing said is heard. Once each time. */
  z.strictObject({ ...at, type: z.literal("deaf") }),
  /**
   * Everyone else the page shows, each with their own `ref`, within about 2 s of a change. Not Aiden, and not shared screens. In a
   * large call Meet shows only some. null: who is there cannot be read at all now, so nothing may rest on an older list.
   */
  z.strictObject({ ...at, type: z.literal("people"), people: z.array(Person).nullable(), /** Aiden and one other person, and Meet's own count says so too. */ pair: z.boolean().default(false) }),
]);

const WAIT_MAX_S = 25;
/** GET /events?after=<n>&wait=<s>. A new `boot` means the service started again and numbers from 1: ask again from 0. */
export const EventsQuery = z.strictObject({ after: z.coerce.number().int().nonnegative().default(0), wait: z.coerce.number().min(0).max(WAIT_MAX_S).default(0) });
export const EventsReply = z.strictObject({ boot: z.uuid(), next: z.number().int().nonnegative(), events: z.array(CallEvent) });
