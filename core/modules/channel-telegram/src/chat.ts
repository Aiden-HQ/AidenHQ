// The owner's messages from the paired chat, handed to an agent's chat as the owner's own words (the `reply` effect with
// `agent`): `@<agent key> …` starts with that agent, anything else goes to Aiden. A forward's text is someone else's: it
// lands as passed-on text, fenced with who sent it, before the owner's fixed line. `/stop` (or `/stop @<agent key>`) stops the
// live run on that agent's chat (the `stop` effect), Aiden's by default. A reply to one of the bot's notices goes to that
// notice's task.
type Delivered = { position: string; kind: string; actor: unknown; body: unknown };
type Effect =
  | { kind: "reply"; position: string; agent: string; body: string; passed?: string }
  | { kind: "reply"; position: string; task: string; wait?: string; body: string }
  | { kind: "stop"; position: string; agent: string };

const AIDEN = "chief-of-staff";
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.kind === "string";

export function chat(events: Delivered[]): Effect[] {
  const out: Effect[] = [];
  for (const e of events) {
    if (e.kind !== "message" || !isMap(e.actor) || e.actor.attestedOwner !== true || !isMap(e.body) || typeof e.body.text !== "string" || !e.body.text.trim()) continue;
    const text = e.body.text.trim();
    const data = isMap(e.body.data) ? e.body.data : {};
    if (typeof data.forwarded_from === "string") {
      // Who sent it first is someone else's words too: it stays inside the fenced text, and the owner's line is fixed.
      out.push({ kind: "reply", position: e.position, agent: AIDEN, body: "I forwarded you the message above.", passed: `Forwarded from ${data.forwarded_from}:\n\n${text}` });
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
      out.push({ kind: "reply", position: e.position, task: thread.task, ...(typeof thread.wait === "string" ? { wait: thread.wait } : {}), body: text });
      continue;
    }
    const to = /^@([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/.exec(text);
    out.push({ kind: "reply", position: e.position, agent: to?.[1] ?? AIDEN, body: to?.[2]?.trim() || text });
  }
  return out;
}

export function handle(handler: string, input: unknown): Effect[] {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  if (handler === "owner_chat") return chat(events);
  throw new Error(`no handler ${handler}`);
}
