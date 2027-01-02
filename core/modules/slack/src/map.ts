// Slack's payloads as rows and events (nothing here touches a store or a socket).
import { capText, GROUP_GATE, retryAfterMs as retryAfterOf, type Addressing, type Json, type Row, type SourceEvent } from "@aidenhq/core-sdk";

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
/** How long Slack asked a 429 caller to wait; 30 s when it says nothing usable. */
export const retryAfterMs = (headers: Record<string, string>): number => retryAfterOf(headers) || 30_000;
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const objs = (v: unknown): Obj[] => list(v).filter(isObj);
export const jsonOf = (v: unknown): Json | undefined => {
  try {
    return JSON.parse(JSON.stringify(v)) ?? undefined;
  } catch {
    return undefined;
  }
};

// A Slack `ts` ("1700000000.000100", seconds) as an ISO time.
export const tsDate = (ts: unknown): string | null => {
  const s = str(ts);
  return s !== undefined && Number.isFinite(Number(s)) ? new Date(Math.round(Number(s) * 1000)).toISOString() : null;
};
export const tsAt = (ms: number): string => (ms / 1000).toFixed(6);

// `host` is the workspace's own address (`acme.slack.com`); without it, slack.com redirects to the signed-in workspace.
export function permalink(channel: string, ts: string, host?: string): string {
  return `https://${host || "slack.com"}/archives/${channel}/p${ts.replace(".", "")}`;
}

// A pairing code is a live credential: a message shaped like one is never stored or forwarded as chat. An edit keeps the
// new text under `message.text`, so both are checked.
const CODE = /^[A-Za-z0-9_-]{22}$/;
const codeShaped = (t: unknown): boolean => typeof t === "string" && CODE.test(t.trim());

const CHANNEL_KINDS = new Map([["channel", "public"], ["group", "private"], ["im", "im"], ["mpim", "mpim"]]);
const channelType = (t: unknown): string | undefined => CHANNEL_KINDS.get(String(t));
// A conversation from users.conversations as our channel_type (fails closed to private).
export const conversationType = (c: Obj): string => (c.is_im ? "im" : c.is_mpim ? "mpim" : c.is_private || c.is_group ? "private" : c.is_channel ? "public" : "private");
// What a channel id says of its kind when the listing that carried the type is not at hand: `D` is a DM; `C` never is.
export const guessType = (channel: string): string | undefined => (channel.startsWith("D") ? "im" : undefined);

type Extracted = { text: string; mentions: string };
// Literal block text can contain mention-shaped characters; classification reads a mention-free copy so only real elements count.
const withoutMentions = (text: string): string => text.replace(/<(?=[@!#])/g, "< ");
const textObject = (v: unknown): Extracted => {
  if (!isObj(v)) return { text: "", mentions: "" };
  const text = str(v.text) ?? "";
  return { text, mentions: str(v.type) === "mrkdwn" ? text : withoutMentions(text) };
};
const linkText = (e: Obj): string => {
  const url = str(e.url);
  const label = str(e.text);
  return !url ? (label ?? "") : label && label !== url ? `<${url}|${label}>` : `<${url}>`;
};
const inlineText = (elements: unknown): Extracted => {
  let text = "";
  let literal = "";
  let mentions = "";
  const flush = () => {
    mentions += withoutMentions(literal);
    literal = "";
  };
  for (const e of objs(elements)) {
    const kind = str(e.type);
    if (kind === "text") {
      const s = str(e.text) ?? "";
      text += s;
      literal += s;
      continue;
    }
    let s = "";
    let actual = false;
    switch (kind) {
      case "link":
        s = linkText(e);
        break;
      case "emoji": {
        const name = str(e.name);
        s = name ? `:${name}:` : "";
        break;
      }
      case "user": {
        const id = str(e.user_id);
        s = id ? `<@${id}>` : "";
        actual = true;
        break;
      }
      case "channel": {
        const id = str(e.channel_id);
        s = id ? `<#${id}>` : "";
        actual = true;
        break;
      }
      case "usergroup": {
        const id = str(e.usergroup_id);
        s = id ? `<!subteam^${id}>` : "";
        actual = true;
        break;
      }
      case "broadcast": {
        const range = str(e.range);
        s = range ? `<!${range}>` : "";
        actual = true;
        break;
      }
      case "date":
        s = str(e.fallback) ?? "";
        break;
      default:
        break;
    }
    if (!s) continue;
    text += s;
    if (actual) {
      flush();
      mentions += s;
    } else {
      literal += s;
    }
  }
  flush();
  return { text, mentions };
};
const richElement = (e: Obj): Extracted[] => {
  switch (str(e.type)) {
    case "rich_text_section":
    case "rich_text_preformatted":
    case "rich_text_quote":
      return [inlineText(e.elements)];
    case "rich_text_list":
      return objs(e.elements).flatMap(richElement);
    default:
      return [];
  }
};
const blockParts = (b: Obj): Extracted[] => {
  switch (str(b.type)) {
    case "rich_text":
      return objs(b.elements).flatMap(richElement);
    case "section": {
      const parts = [textObject(b.text)];
      for (const f of objs(b.fields)) parts.push(textObject(f));
      return parts;
    }
    case "header":
      return [textObject(b.text)];
    case "context":
      return objs(b.elements).map((x) => textObject(x));
    default:
      return [];
  }
};
const visibleParts = (blocks: unknown): Extracted[] =>
  objs(blocks)
    .flatMap(blockParts)
    .filter((p) => p.text.trim().length > 0);
const fromParts = (parts: Extracted[]): Extracted => ({ text: parts.map((p) => p.text).join("\n"), mentions: parts.map((p) => p.mentions).join("\n") });
const bodyExtract = (m: Obj): Extracted => {
  const text = str(m.text);
  // Slack puts the same text in `text` as the blocks' plain-text fallback; reading both duplicates it.
  return text && text.trim() ? { text, mentions: text } : fromParts(visibleParts(m.blocks));
};

export const bodyText = (m: Obj): string => bodyExtract(m).text;
export const mentionText = (m: Obj): string => bodyExtract(m).mentions;
export const carriesCode = (m: Obj | undefined): boolean => (m ? codeShaped(bodyText(m)) || (isObj(m.message) && codeShaped(bodyText(m.message))) : false);

export function fullText(m: Obj): string {
  const parts: (string | undefined)[] = [bodyText(m)];
  // Link unfurls are Slack's previews of a URL in the text, added later by a message_changed: not the message's words.
  for (const a of objs(m.attachments)) if (!a.from_url && !a.is_msg_unfurl) parts.push(str(a.pretext), str(a.title), str(a.text) ?? str(a.fallback));
  for (const f of objs(m.files)) parts.push(str(f.title) ?? str(f.name));
  return parts.filter(Boolean).join("\n");
}

// Files a bound read staged (keyed deterministically by message and file) and those it could not stage, with why. The event
// carries only the keys; the kernel holds the bytes under the module's own key until a task attaches them.
export type StagedFiles = {
  staged: { key: string; name: string }[];
  omitted: { key: string; name: string; why: string }[];
};

// One key per message revision and file: a bound read stages under it and the mapper derives the same key for that revision.
export const fileKey = (channel: string, ts: string, id: string, revision?: string): string => `slack:${channel}:${ts}:${id}${revision ? `:${revision}` : ""}`.slice(0, 200);

// A file name as one plain line: no control characters, quotes, backticks or path marks.
export function fileNameOf(f: Obj, index: number): string {
  const raw = str(f.name) ?? str(f.title) ?? "";
  const plain = raw.replace(/[\u0000-\u001f\u007f<>"`|*?:\\/]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return plain || `file-${index + 1}`;
}

function mediaOf(v: unknown): StagedFiles | undefined {
  if (!isObj(v)) return undefined;
  const staged = objs(v.staged).flatMap((f) => {
    const key = str(f.key);
    const name = str(f.name);
    return key && name ? [{ key, name }] : [];
  });
  const omitted = objs(v.omitted).flatMap((f) => {
    const key = str(f.key);
    const name = str(f.name);
    const why = str(f.why);
    return key && name && why ? [{ key, name, why }] : [];
  });
  return { staged, omitted };
}

function eventFiles(ev: Obj, opts: { channel: string; ts: string; media: StagedFiles | undefined; revision?: string }): Json[] | undefined {
  const list = objs(ev.files);
  if (!list.length) return undefined;
  const staged = new Map((opts.media?.staged ?? []).map((f) => [f.key, f]));
  const omitted = new Map((opts.media?.omitted ?? []).map((f) => [f.key, f]));
  return list.map((f, i) => {
    const key = fileKey(opts.channel, opts.ts, str(f.id) ?? `i${i}`, opts.revision);
    const name = fileNameOf(f, i);
    const s = staged.get(key);
    if (s) return { key, name: s.name };
    const miss = omitted.get(key);
    return { name: miss?.name ?? name, why: miss?.why ?? "not downloaded from Slack" };
  });
}

export type Team = { team: string; domain: string };

function messageRow(team: Team, channel: string, m: Obj, type: string | undefined): Row {
  const t = capText(fullText(m));
  const ts = String(m.ts);
  return {
    team_id: team.team, channel_id: channel, ts, ...(type ? { channel_type: type } : {}), user_id: str(m.user) ?? null, bot_id: str(m.bot_id) ?? null, subtype: str(m.subtype) ?? null,
    text: t.text, text_truncated: t.truncated, thread_ts: str(m.thread_ts) ?? null, source_ts: tsDate(ts), edited_at: tsDate(isObj(m.edited) ? m.edited.ts : undefined), deleted: false, permalink: permalink(channel, ts, team.domain),
  };
}

export const tombstone = (team: Team, channel: string, ts: string, type?: string): Row => ({ team_id: team.team, channel_id: channel, ts, ...(type ? { channel_type: type } : {}), text: null, text_truncated: false, deleted: true, permalink: permalink(channel, ts, team.domain) });

export type Write = { row: Row; tombstone: boolean };

// A Slack message object as its write: a message row, or a tombstone for a deleted thread parent. A pairing code in the DM with the
// instance's own bot (`direct`) keeps its metadata and loses its text.
export function messageWrite(team: Team, channel: string, m: Obj, type: string | undefined, direct: boolean): Write {
  if (m.subtype === "tombstone") return { row: tombstone(team, channel, String(m.ts), type), tombstone: true };
  if (direct && carriesCode(m)) return { row: { ...messageRow(team, channel, m, type), text: null, text_truncated: false }, tombstone: false };
  return { row: messageRow(team, channel, m, type), tombstone: false };
}

// One Events API `message` event as its write (an edit updates the row, a delete is a tombstone), or none.
export function eventWrite(body: unknown, team: Team, direct: boolean): Write | null {
  const ev = isObj(body) && isObj(body.event) ? body.event : undefined;
  const channel = str(ev?.channel);
  if (!ev || ev.type !== "message" || !channel) return null;
  const type = channelType(ev.channel_type);
  if (ev.subtype === "message_deleted") {
    const ts = str(ev.deleted_ts);
    return ts ? { row: tombstone(team, channel, ts, type), tombstone: true } : null;
  }
  // An edit's new text lives under `message`; the DM-ness is the outer event's.
  const m = ev.subtype === "message_changed" ? (isObj(ev.message) ? ev.message : undefined) : ev;
  if (!m || !str(m.ts)) return null;
  return messageWrite(team, channel, m, type, direct);
}

// The entry point of messages sent to the instance's own bot: a conversation with it is its own conversation.
export const BOT_ENTRY = "slack:bot";
// The entry point of messages sent to an agent's own Slack app: `slack:app:<app id>`.
export const APP_ENTRY = "slack:app:";

export type Target = { to: string; entry: string };
// What classification reads of the instance: the bots of ours by user id (the instance's and each agent's app) and, for one
// DM, the bot of ours that is in it and who is in it.
export type Route = { team?: string; bots?: Record<string, Target>; dm?: Target | undefined; members?: string[] | undefined; size?: number | undefined; isBot?: (user: string) => boolean | undefined; observe?: (text: string) => Promise<void> };

const KINDS = new Set(["message", "app_mention"]);
// The owner's task emoji: reacting with it hands a message to Intake.
export const TASK_EMOJI = "pushpin";
const SYSTEM_SUBTYPES = new Set(["channel_join", "channel_leave", "group_join", "group_leave"]);
const OWN_SUBTYPES = new Set(["thread_broadcast", "file_share"]);
const CHANNEL_TYPES = new Set(["channel", "group", "public", "private"]);
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const HUMAN = /^[UW][A-Z0-9]{2,}$/;
export const mentionedUsers = (text: string): string[] => [...text.matchAll(MENTION)].map((m) => m[1] ?? "");

// Who a message is addressed to, decided once for every copy of it (live, poll, any reader) from its text and place, never from
// who delivered it: only a person's plain message addresses a bot. A DM goes to the bot of ours that is in it (undefined when
// its peer is no bot of ours); anywhere else, the first of our bots its text names.
export function addressedTo(text: string, type: string | undefined, o: { human: boolean; route: Route | undefined }): Target | undefined {
  const route = o.route;
  if (!route || !o.human) return undefined;
  if (type === "im") return route.dm;
  for (const m of text.matchAll(MENTION)) {
    const bot = m[1] ?? "";
    const t = route.bots?.[bot];
    // A group DM without the bot cannot take its entry: its agent is reached, and the owner's account answers.
    if (t) return type === "mpim" && !route.members?.includes(bot) ? { to: t.to, entry: "" } : t;
  }
  return undefined;
}

const GROUP_MENTION = /<!(?:here|channel|everyone)(?:\|[^>]*)?>|<!subteam\^/;
export const conversationKind = (type: string | undefined): Addressing["conversation"] | null => (type ? (KIND_OF.get(type) ?? null) : null);
const KIND_OF = new Map<string, Addressing["conversation"]>([["im", "direct"], ["mpim", "group"], ["channel", "channel"], ["group", "channel"], ["public", "channel"], ["private", "channel"]]);

/**
 * Who a message is addressed to, from its own fields and what the warehouse says of its thread and conversation (`earlier`:
 * the owner wrote in its thread before it; `recent`: the owner wrote in the conversation in the 24 hours before it; each
 * undefined when not read). The conversation's kind is Slack's `channel_type`, never the id (a group DM's id can start with C).
 * Facts about the owner are null while the owner is not verified; a member count only when Slack stated it (a group DM's members, a channel's `num_members`).
 */
export function addressingOf(m: { type: string | undefined; text: string; owner: string | undefined; reply: boolean; parentUser: string | undefined; members: number | undefined; earlier?: boolean | undefined; recent?: boolean | undefined; userTeam?: string | undefined; team?: string | undefined }): Addressing {
  const conversation = conversationKind(m.type);
  const named = mentionedUsers(m.text);
  const owner = m.owner;
  const others = owner ? named.some((u) => u !== owner) : named.length ? null : false;
  // A top-level message has no earlier thread to be in, and answers nobody's message.
  const replyToOwner = !owner ? null : !m.reply ? false : m.parentUser ? m.parentUser === owner : null;
  const inThread = !owner ? null : !m.reply ? false : m.parentUser === owner ? true : (m.earlier ?? null);
  return {
    conversation,
    conversation_size: conversation === "direct" ? 2 : (conversation === "group" || conversation === "channel") && m.members ? m.members : null,
    mentions_owner: owner ? named.includes(owner) : null,
    mentions_others: others,
    group_mention: GROUP_MENTION.test(m.text),
    reply_to_owner: replyToOwner,
    owner_in_thread: inThread,
    owner_active_recent: owner ? (m.recent ?? null) : null,
    external: m.userTeam && m.team ? m.userTeam !== m.team : null,
  };
}

// What a pin is announced as: one event per observed transition, keyed by the message and the transition's own time. It has no `object` of its
// own to share with the message it is on (each transition is its own work for Intake); `thread` is the thread the message is in (the message itself when it starts none), so a pin on a reply is its thread's, `data.target` names it
// for the scope's held pins.
export type Pin = { channel: string; ts: string };
export const pinEvent = (pin: Pin, kind: "reaction_added" | "reaction_removed", at: string, owner: string, team: string, how: "event" | "seen" = "event", root?: string): SourceEvent => ({
  connection: "slack", ns: team, resource: pin.channel, id: `${eventId(pin.channel, pin.ts)}:${kind}:${how === "seen" ? "seen:" : ""}${at}`, kind, author: owner,
  text: `:${TASK_EMOJI}: ${kind === "reaction_added" ? "added to" : "removed from"} the message ${pin.ts}`, bot: false, url: permalink(pin.channel, pin.ts), thread: root ?? pin.ts,
  data: { emoji: TASK_EMOJI, ...(tsDate(pin.ts) ? { sent_at: tsDate(pin.ts) } : {}), target: { channel: pin.channel, ts: pin.ts } },
});

// The emoji that acknowledges a summons, by an agent on the owner's own sign-in too: it says "seen", never an answer.
export const ACK_EMOJI = "eyes";

// The owner's task emoji added or removed on a message (a pin), or any other emoji they added (a `reaction`, which may answer the
// message; like a pin it is not attested as theirs, since an agent can react on their sign-in). Anyone else's reaction, another emoji taken back and the acknowledgement are no event.
function reactionEvent(ev: Obj | undefined, owner: string | undefined, team: string): SourceEvent | null | undefined {
  const kind = str(ev?.type);
  if (kind !== "reaction_added" && kind !== "reaction_removed") return undefined;
  const item = isObj(ev?.item) ? ev.item : undefined;
  const channel = str(item?.channel);
  const ts = str(item?.ts);
  const at = str(ev?.event_ts);
  if (!owner || str(ev?.user) !== owner || str(item?.type) !== "message" || !channel || !ts || !at) return null;
  const emoji = str(ev?.reaction);
  if (emoji === TASK_EMOJI) return pinEvent({ channel, ts }, kind, at, owner, team);
  if (!emoji || emoji === ACK_EMOJI || kind === "reaction_removed") return null;
  return {
    connection: "slack", ns: team, resource: channel, id: `${eventId(channel, ts)}:reaction:${emoji}:${at}`, kind: "reaction", author: owner,
    text: `:${emoji}: added to the message ${ts}`, bot: false, url: permalink(channel, ts), thread: ts, data: { emoji, target: { channel, ts } },
  };
}

// A message's identity is its channel and ts inside the team (the event's `ns`); an edit is a revision of it (`edited.ts`).
export const eventId = (channel: string, ts: string): string => `${channel}:${ts}`;
const MESSAGE_AT = /([CGD][A-Z0-9]+):(\d{1,12}\.\d{1,8})/;
/** The channel and ts of the message an event id names, wherever a revision or a transition follows them. */
export function messageOf(id: string): { channel: string; ts: string } | undefined {
  const m = MESSAGE_AT.exec(id);
  return m?.[1] && m[2] ? { channel: m[1], ts: m[2] } : undefined;
}

// What a message is to the instance: the event it announces, and whether Intake needs it with bulk ingest off.
export type Mapped = { event: SourceEvent; needed: boolean };

// An envelope as a routine's event: messages and mentions with text, bot posts flagged `bot`, system subtypes dropped. One mapping
// for the live feed and every poll, whatever account or reader brought the message, so every copy is the same event (same `ns`, id and
// revision, same routing facts). `from_owner` is decided in code from the author alone (the verified owner, no bot marker, a plain
// message). `known`: a thread the owner is in that the warehouse already knows of.
export function eventOf(body: unknown, owner: string | undefined, route: Route | undefined, known = false): Mapped | null {
  const outer = isObj(body) && isObj(body.event) ? body.event : undefined;
  const team = (isObj(body) ? str(body.team_id) : undefined) ?? route?.team;
  const media = mediaOf(isObj(body) ? body.media : undefined);
  if (!team) return null;
  const reaction = reactionEvent(outer, owner, team);
  if (reaction !== undefined) return reaction ? { event: reaction, needed: true } : null;
  // An edit is a message revision of its own: its new text lives under `message`, the place under the outer event.
  const ev = outer?.subtype === "message_changed" && isObj(outer.message) ? { ...outer.message, type: "message", channel: outer.channel, channel_type: outer.channel_type } : outer;
  // A deletion is the message's last revision: Intake retires what it made of it. Slack keeps a deleted thread parent as a tombstone.
  const channelOf = str(outer?.channel);
  const gone = outer?.subtype === "message_deleted" ? str(outer.deleted_ts) : ev?.subtype === "tombstone" ? str(ev.ts) : undefined;
  if (channelOf && gone) {
    return { event: { connection: "slack", ns: team, resource: channelOf, id: `${eventId(channelOf, gone)}:deleted`, kind: "message", object: eventId(channelOf, gone), deleted: true }, needed: true };
  }
  const kind = str(ev?.type);
  const channel = str(ev?.channel);
  const ts = str(ev?.ts);
  const extracted = ev ? bodyExtract(ev) : { text: "", mentions: "" };
  const subtype = str(ev?.subtype);
  // A file shared with no caption arrives as an empty-text `file_share`: its file names are its words.
  const names = ev && subtype === "file_share" ? objs(ev.files).map((f, i) => fileNameOf(f, i)) : [];
  const text = extracted.text.trim() || (names.length ? names.join("\n") : "");
  if (!ev || !kind || !KINDS.has(kind) || !channel || !ts || !text) return null;
  const mentions = extracted.mentions.trim();
  if (subtype && SYSTEM_SUBTYPES.has(subtype)) return null;
  const edit = tsDate(isObj(ev.edited) ? ev.edited.ts : undefined) ? str(isObj(ev.edited) ? ev.edited.ts : undefined) : undefined;
  const type = str(ev.channel_type);
  const dm = type === "im" || type === "mpim";
  const author = str(ev.user) ?? str(ev.bot_id);
  const bot = subtype === "bot_message" || Boolean(str(ev.bot_id) || str(ev.app_id));
  // A human's file share or broadcast reply is still a person's message (addressed like a plain one).
  const human = !bot && HUMAN.test(str(ev.user) ?? "") && (!subtype || OWN_SUBTYPES.has(subtype));
  const target = addressedTo(mentions, type, { human, route });
  const inChannel = type ? CHANNEL_TYPES.has(type) : /^[CG]/.test(channel);
  const root = str(ev.thread_ts);
  const thread = inChannel ? (root ?? ts) : root && root !== ts ? root : undefined;
  const namedOwner = Boolean(owner) && new RegExp(`<@${owner}[>|]`).test(mentions);
  const fromOwner = Boolean(owner) && author === owner && !bot && (!subtype || OWN_SUBTYPES.has(subtype));
  const named = mentionedUsers(mentions);
  const ownerThread = Boolean(owner) && str(ev.parent_user_id) === owner;
  const ours = named.some((u) => route?.bots?.[u] !== undefined);
  const otherBot = !target && !dm && !bot && HUMAN.test(str(ev.user) ?? "") && author !== owner && (!subtype || OWN_SUBTYPES.has(subtype)) && !namedOwner && !ownerThread && named.some((u) => u !== owner && !ours && route?.isBot?.(u) === true);
  const parties = [...new Set([...named, ...(dm ? (route?.members ?? []) : [])])].filter((u) => u !== author);
  const revision = edit;
  // A message is at its own time through its edits: the owner's edit of an old post is no later reply.
  const sentAt = tsDate(ts);
  const files = eventFiles(ev, { channel, ts, media, ...(edit ? { revision: edit } : {}) });
  const addressing = addressingOf({ type, text: mentions, owner, reply: root !== undefined && root !== ts, parentUser: str(ev.parent_user_id), members: type === "mpim" ? route?.members?.length : route?.size, userTeam: str(ev.user_team), team });
  // A person's message in a small channel (a size Slack stated) is read by Intake though it names nobody: it may still be an ask.
  const small = !bot && addressing.conversation === "channel" && addressing.conversation_size !== null && addressing.conversation_size < GROUP_GATE;
  const needed = dm || target !== undefined || namedOwner || ours || fromOwner || ownerThread || known || small;
  return {
    needed,
    event: {
      connection: "slack", ns: team, resource: channel, id: eventId(channel, ts), ...(revision ? { revision } : {}), object: eventId(channel, ts), kind: target ? "message" : kind, ...(author ? { author } : {}), text: text.slice(0, 2000), bot,
      url: permalink(channel, ts), ...(thread ? { thread } : {}), from_owner: fromOwner, ...(parties.length ? { parties } : {}),
      ...(target ? { to_agent: target.to, entry: target.entry } : {}), ...(text.length > 2000 ? { truncated: true } : {}), data: { ...(sentAt ? { sent_at: sentAt } : {}), ...(otherBot ? { other_bot: true } : {}), ...(files ? { files } : {}) }, addressing,
    },
  };
}

// A polled message as its event: the same mapping as a live one, from the message and where it was read.
export function messageEvent(m: Obj, channel: string, type: string | undefined, name: string | undefined, o: { ownerId?: string | undefined; route?: Route | undefined; team: Team; known?: boolean; media?: StagedFiles | undefined }): Mapped | null {
  const mapped = eventOf({ event: { ...m, type: "message", channel, channel_type: type }, team_id: o.team.team, ...(o.media ? { media: o.media } : {}) }, o.ownerId, o.route, o.known);
  if (!mapped) return null;
  const e = mapped.event;
  const named = name && (type === "public" || type === "private") ? { resource_name: `#${name.slice(0, 80)}` } : {};
  const data = { ...e.data, ...named };
  return { needed: mapped.needed, event: { ...e, url: permalink(channel, String(m.ts), o.team.domain), ...(Object.keys(data).length ? { data } : {}) } };
}

