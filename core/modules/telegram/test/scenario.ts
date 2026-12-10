// A synthetic Telegram account, as the adapter's normalized updates tell it: nothing here is real chat text. `pre` waits in the adapter's queue before
// the connect, `history` is what the backfill walk returns, `live` arrives after. The legacy golden (tapes/scenario.legacy.json) was written by the
// legacy ingest on the same scenario, rebuilt as TDLib messages.
export const T0 = new Date("2026-12-06T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(T0.getTime() + ms).toISOString();

const chat = (id: string, type: "dm" | "group" | "channel", title: string, muted = false) => ({ id, type, title, muted, folders: [], archived: false });
export const DM = chat("7", "dm", "Sam Example");
export const GROUP = chat("8", "group", "Synthetic Crew", true);
export const CHANNEL = chat("9", "channel", "Synthetic Feed", true);

const message = (c: typeof DM, id: string, when: number, o: Record<string, unknown> = {}) => ({
  kind: "message" as const, chat: c, message_id: id, at: at(when), sender_id: "20", outgoing: false, from_owner: false, bot: false, text: `synthetic text ${id}`, media: null, reply_to_message_id: null,
  thread_root_id: null, topic_id: null, mentions_me: false, replies_to_me: false, agent_sent: false, ...o,
});

export type Fact = { phase: "pre" | "history" | "live"; u: Record<string, unknown> & { kind: string } };
export const scenario: Fact[] = [
  { phase: "pre", u: message(DM, "5", -DAY) },
  { phase: "history", u: message(DM, "1", -5 * DAY) },
  { phase: "history", u: message(DM, "2", -3 * DAY, { replies_to_me: true, reply_to_message_id: "1", thread_root_id: "1" }) },
  { phase: "history", u: message(GROUP, "3", -2 * DAY, { media: { kind: "photo", size: 2048 }, text: null }) },
  { phase: "live", u: message(DM, "10", MIN) },
  { phase: "live", u: message(GROUP, "11", 2 * MIN) },
  { phase: "live", u: message(GROUP, "12", 3 * MIN, { mentions_me: true, topic_id: "4" }) },
  { phase: "live", u: message(CHANNEL, "13", 4 * MIN) },
  { phase: "live", u: message(DM, "14", 5 * MIN, { sender_id: "42", outgoing: true, from_owner: true }) },
  { phase: "live", u: message(DM, "15", 6 * MIN, { sender_id: "42", outgoing: true, from_owner: true, agent_sent: true }) },
  { phase: "live", u: { kind: "edit", chat: DM, message_id: "10", text: "synthetic text 10, edited", media: null, edit_date: at(7 * MIN), revision: "1796558820:ab12cd34" } },
  { phase: "live", u: { kind: "edited", chat: DM, message_id: "10", at: at(7 * MIN) } },
  { phase: "live", u: { kind: "reaction", chat: DM, message_id: "10", reactions: [{ reaction: "👍", count: 1, mine: false }] } },
  { phase: "live", u: { kind: "delete", chat: GROUP, message_ids: ["11"] } },
  { phase: "live", u: { kind: "delete", chat: CHANNEL, message_ids: ["13"] } },
  { phase: "live", u: { kind: "chat", chat: { ...DM, title: "Sam Example (renamed)" } } },
  { phase: "live", u: { kind: "user", user_id: "20", handle: "sam", display_name: "Sam Example", is_bot: false } },
];
