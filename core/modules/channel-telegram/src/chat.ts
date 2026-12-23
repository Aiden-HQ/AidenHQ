import { isMap } from "@aidenhq/core-sdk";
// The owner's messages from the paired chat, handed to an agent's chat as the owner's own words (the `reply` effect with
// `agent`): `@<agent key> …` starts with that agent, anything else goes to Aiden. A forward's text is someone else's: it
// lands as passed-on text, fenced with who sent it, before the owner's fixed line. `/stop` (or `/stop @<agent key>`) stops the
// live run on that agent's chat (the `stop` effect), Aiden's by default. A reply to one of the bot's notices goes to that
// notice's task. A photo or file the owner sent rides with the message (`files`, staged when the update was read) and is
// named in its words; a voice note's words are echoed back first (`say`), so a misheard word is seen; a file or voice note
// that couldn't be had is the line the owner hears instead.
type Delivered = { position: string; kind: string; actor: unknown; body: unknown };
type Effect =
  | { kind: "reply"; position: string; agent: string; body: string; passed?: string; files?: string[] }
  | { kind: "reply"; position: string; task: string; wait?: string; exact?: true; body: string; files?: string[] }
  | { kind: "stop"; position: string; agent: string }
  | { kind: "say"; position: string; text: string }
  | { kind: "decide"; position: string; answer: "approve" | "reject"; decision?: string; digest?: string; shown?: string; all?: true; before?: number }
  | { kind: "answer"; position: string; question: string; option: number; label: string; shown: string };

const AIDEN = "chief-of-staff";
const ECHO_MAX = 3_900;
// At most ECHO_MAX UTF-16 units, never splitting a character.
function clip(t: string): string {
  if (t.length <= ECHO_MAX) return t;
  let out = "";
  for (const ch of t) {
    if (out.length + ch.length > ECHO_MAX) break;
    out += ch;
  }
  return `${out}…`;
}
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.kind === "string";

// What a button's data says: a decision (its id and the digest's start), every waiting decision, or the Nth option of a question.
const DECIDE = /^d:([ar]):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{16,64})$/;
const DECIDE_ALL = /^D:([ar]):(\d{10,15}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
// A module's question and the place of the option tapped.
const QUESTION = /^q:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-2])$/;
const OPTION = /^o:\d$/;
// The label the owner saw on a button is the answer sent: printable ASCII only.
const LABEL = /^[\x20-\x7E]{1,64}$/;

// A button press of the paired chat: the owner's own, as `owner_chat` hands it over.
function press(e: Delivered, body: Record<string, unknown>): Effect[] {
  const data = isMap(body.data) ? body.data : {};
  const cb = typeof data.callback === "string" ? data.callback : "";
  const one = DECIDE.exec(cb);
  if (one) return [{ kind: "decide", position: e.position, answer: one[1] === "a" ? "approve" : "reject", decision: String(one[2]), digest: String(one[3]), shown: typeof data.shown === "string" ? data.shown : "" }];
  const all = DECIDE_ALL.exec(cb);
  if (all) return [{ kind: "decide", position: e.position, answer: all[1] === "a" ? "approve" : "reject", all: true, before: Number(all[2]), decision: String(all[3]) }];
  const asked = QUESTION.exec(cb);
  if (asked) return [{ kind: "answer", position: e.position, question: String(asked[1]), option: Number(asked[2]), label: typeof data.label === "string" ? data.label : "", shown: typeof data.shown === "string" ? data.shown : "" }];
  const thread = isMap(data.reply_to) && typeof data.reply_to.task === "string" ? data.reply_to : undefined;
  if (OPTION.test(cb) && thread && typeof data.label === "string" && LABEL.test(data.label)) return [{ kind: "reply", position: e.position, task: String(thread.task), ...(typeof thread.wait === "string" ? { wait: thread.wait } : {}), body: data.label, ...(typeof thread.wait === "string" ? { exact: true as const } : {}) }];
  return [];
}

export function chat(events: Delivered[]): Effect[] {
  const out: Effect[] = [];
  for (const e of events) {
    if (e.kind === "callback" && isMap(e.actor) && e.actor.attestedOwner === true && isMap(e.body)) {
      out.push(...press(e, e.body));
      continue;
    }
    if (e.kind !== "message" || !isMap(e.actor) || e.actor.attestedOwner !== true || !isMap(e.body)) continue;
    const data = isMap(e.body.data) ? e.body.data : {};
    const caption = typeof e.body.text === "string" ? e.body.text.trim() : "";
    const files = Array.isArray(data.files) ? data.files.filter(isMap).filter((f) => typeof f.key === "string" && typeof f.name === "string") : [];
    const keys = files.map((f) => String(f.key));
    const heard = typeof data.heard === "string" ? data.heard.trim() : "";
    if (typeof data.say === "string" && data.say) out.push({ kind: "say", position: e.position, text: data.say });
    // The echo fits one notice; the transcript itself reaches the task whole.
    if (heard) out.push({ kind: "say", position: e.position, text: `🎙 Heard: "${clip(heard)}"` });
    // The words, then the files named, as the Board's chat posts a message with files.
    const named = files.length ? `${caption ? `${caption}\n\n` : ""}${files.map((f) => `Attached: \`${String(f.name)}\``).join("\n")}` : caption;
    const text = heard ? `${named ? `${named}\n\n` : ""}(voice note, transcribed) ${heard}` : named;
    if (!text) continue;
    const more = keys.length ? { files: keys } : {};
    if (typeof data.forwarded_from === "string") {
      // Who sent it first is someone else's words too: it stays inside the fenced text, and the owner's line is fixed.
      out.push({ kind: "reply", position: e.position, agent: AIDEN, body: "I forwarded you the message above.", passed: `Forwarded from ${data.forwarded_from}:\n\n${text}`, ...more });
      continue;
    }
    // Only the bare command stops: `/stop@some_bot` names a bot this one can't tell is itself, so it does nothing at all.
    if (/^\/stop@/.test(text)) continue;
    const stop = /^\/stop(?:\s+@([a-z0-9][a-z0-9_-]{0,63}))?$/.exec(text);
    if (stop) {
      out.push({ kind: "stop", position: e.position, agent: stop[1] ?? AIDEN });
      continue;
    }
    // A reply to one of the bot's notices goes to that notice's task, answering its question when it asks one.
    const thread = isMap(data.reply_to) && typeof data.reply_to.task === "string" ? data.reply_to : undefined;
    if (thread && typeof thread.task === "string") {
      out.push({ kind: "reply", position: e.position, task: thread.task, ...(typeof thread.wait === "string" ? { wait: thread.wait } : {}), body: text, ...more });
      continue;
    }
    const to = /^@([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/.exec(text);
    out.push({ kind: "reply", position: e.position, agent: to?.[1] ?? AIDEN, body: to?.[2]?.trim() || text, ...more });
  }
  return out;
}

export function handle(handler: string, input: unknown): Effect[] {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  if (handler === "owner_chat") return chat(events);
  throw new Error(`no handler ${handler}`);
}
