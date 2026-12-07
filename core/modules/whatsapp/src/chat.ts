import type { HostApi } from "@aidenhq/core-sdk";

// What the owner writes in their Aiden group, handed to an agent's chat as the owner's own words (the `reply` effect with `agent`):
// `@<agent key> …` starts with that agent, anything else goes to Aiden. A line that quotes one of Aiden's messages goes to that
// message's task, answering its question when it asks one. `/stop` (or `/stop @<agent key>`) stops the live run on that agent's
// chat. Approvals are decided there too, by quoting the request: a quoted yes or no is the owner's decision on that very notice.
type Delivered = { position: string; kind: string; actor: unknown; body: unknown };
type Effect =
  | { kind: "reply"; position: string; agent: string; body: string }
  | { kind: "reply"; position: string; task: string; wait?: string; body: string }
  | { kind: "say"; position: string; text: string }
  | { kind: "stop"; position: string; agent: string }
  | { kind: "decide"; position: string; answer: "approve" | "reject"; decision: string; digest: string; quoted: { at: string; id: string } };

const AIDEN = "chief-of-staff";
const CONNECTION = "whatsapp_account";
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.kind === "string";
// A plain yes or no, nothing else (a longer line is the owner's words to the task).
const YES = /^\s*(yes|y|approve|approved|ok|okay|apply|\u{1F44D})\s*[.!]?\s*$/iu;
const NO = /^\s*(no|n|reject|rejected|\u{1F44E})\s*[.!]?\s*$/iu;

export async function chat(events: Delivered[], ctx: Pick<HostApi, "host">): Promise<Effect[]> {
  const out: Effect[] = [];
  for (const e of events) {
    if (e.kind !== "owner_message" || !isMap(e.actor) || e.actor.attestedOwner !== true || !isMap(e.body)) continue;
    const text = typeof e.body.text === "string" ? e.body.text.trim() : "";
    if (!text) continue;
    // A line over the cap is not acted on in part: the owner is told to send it shorter (or write on the Board).
    if (isMap(e.body.data) && e.body.data.too_long === true) {
      out.push({ kind: "say", position: e.position, text: "That message is too long for this chat, so I did not act on any of it. Send it in shorter parts, or write it on the Board." });
      continue;
    }
    if (/^\/stop@/.test(text)) continue;
    const stop = /^\/stop(?:\s+@([a-z0-9][a-z0-9_-]{0,63}))?$/.exec(text);
    if (stop) {
      out.push({ kind: "stop", position: e.position, agent: stop[1] ?? AIDEN });
      continue;
    }
    const data = isMap(e.body.data) ? e.body.data : {};
    const quoted = typeof data.reply_to_message_id === "string" ? data.reply_to_message_id : "";
    if (quoted) {
      const hit = await ctx.host("notices.answered", { connection: CONNECTION, match: { "/message_id": quoted } });
      const note = isMap(hit) ? hit : {};
      const verdict = YES.test(text) ? "approve" : NO.test(text) ? "reject" : undefined;
      const decision = isMap(note.decision) && typeof note.decision.id === "string" && typeof note.decision.digest === "string" ? note.decision : undefined;
      if (verdict && decision) {
        out.push({ kind: "decide", position: e.position, answer: verdict, decision: String(decision.id), digest: String(decision.digest), quoted: { at: "/message_id", id: quoted } });
        continue;
      }
      if (typeof note.task === "string") {
        out.push({ kind: "reply", position: e.position, task: note.task, ...(typeof note.wait === "string" ? { wait: note.wait } : {}), body: text });
        continue;
      }
    }
    const to = /^@([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/.exec(text);
    out.push({ kind: "reply", position: e.position, agent: to?.[1] ?? AIDEN, body: to?.[2]?.trim() || text });
  }
  return out;
}

export function handle(handler: string, input: unknown, ctx: Pick<HostApi, "host">): Promise<Effect[]> {
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  if (handler === "owner_chat") return chat(events, ctx);
  throw new Error(`no handler ${handler}`);
}
