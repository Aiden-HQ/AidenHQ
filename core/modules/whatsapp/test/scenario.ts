// A synthetic WhatsApp account, as the adapter's normalized updates tell it: nothing here is real chat text. `pre` waits in the adapter's queue
// before the connect (the link-time history sync), `live` arrives after. The legacy golden (tapes/scenario.legacy.json) was written by the legacy
// ingest on the same scenario.
export const T0 = new Date("2026-12-06T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(T0.getTime() + ms).toISOString();

const chat = (jid: string, type: "dm" | "group", name: string | null, muted = false) => ({ jid, key: jid, type, name, muted, archived: false, member_count: type === "group" ? 3 : null });
export const DM = chat("5551@s.whatsapp.net", "dm", "Sam Example");
export const GROUP = chat("1203-1@g.us", "group", "Synthetic Crew", true);
export const LID = chat("lid9@lid", "dm", null);
// A LID paired with a phone number after it was seen: the chat keeps the key it was first seen under.
const PAIRED = { ...chat("5559@s.whatsapp.net", "dm", null), key: "lid9@lid" };

const message = (c: typeof DM, id: string, when: number, o: Record<string, unknown> = {}) => ({
  kind: "message" as const, chat: c, message_id: id, at: at(when), sender_name: null, sender: c.type === "dm" ? c.jid : "5552@s.whatsapp.net", outgoing: false, from_owner: false, text: `synthetic text ${id}`, media_kind: null,
  reply_to_message_id: null, thread_root_id: null, mentions_me: false, replies_to_me: false, history: false, agent_sent: false, ...o,
});

export type Fact = { phase: "pre" | "live"; u: Record<string, unknown> & { kind: string } };
export const scenario: Fact[] = [
  { phase: "pre", u: message(DM, "D0", -DAY, { history: true }) },
  { phase: "pre", u: message(LID, "X1", -2 * MIN, { history: true }) },
  { phase: "live", u: message(DM, "M1", MIN) },
  { phase: "live", u: message(GROUP, "G1", 2 * MIN) },
  { phase: "live", u: message(GROUP, "G2", 3 * MIN, { mentions_me: true, media_kind: "image", text: null }) },
  { phase: "live", u: message(GROUP, "G3", 3 * MIN, { mentions_me: true, reply_to_message_id: "G1", thread_root_id: "G1" }) },
  { phase: "live", u: message(DM, "M2", 4 * MIN, { sender: "111@s.whatsapp.net", outgoing: true, from_owner: true }) },
  { phase: "live", u: { kind: "edit", chat: DM, message_id: "M1", text: "synthetic text M1, edited", at: at(5 * MIN), revision: "1796558700:ab12cd34" } },
  { phase: "live", u: { kind: "reaction", chat: DM, message_id: "M1", reactor: "5551@s.whatsapp.net", emoji: "+" } },
  { phase: "live", u: { kind: "revoke", chat: GROUP, message_id: "G1", lids: [] } },
  { phase: "live", u: { kind: "revoke", chat: PAIRED, message_id: "X1", lids: ["lid0@lid"] } },
  { phase: "live", u: { kind: "chat", chat: { ...DM, muted: true } } },
  { phase: "live", u: { kind: "user", jid: "5551@s.whatsapp.net", name: "Sam Example", push_name: "sam" } },
];
