// Slack's payloads as rows and events. The mapping is the legacy slack-live's (`map.ts`, `sources.ts`): the same ids,
// the same text rules, the same classification; only the types differ (nothing here touches a store or a socket).
import { capText, type Json, type Row, type SourceEvent } from "@aidenhq/core-sdk";

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const objs = (v: unknown): Obj[] => list(v).filter(isObj);
const asJson = (v: unknown): Json | undefined => {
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
export const carriesCode = (m: Obj | undefined): boolean => (m ? codeShaped(m.text) || codeShaped(isObj(m.message) ? m.message.text : undefined) : false);

const CHANNEL_KINDS = new Map([["channel", "public"], ["group", "private"], ["im", "im"], ["mpim", "mpim"]]);
const channelType = (t: unknown): string | undefined => CHANNEL_KINDS.get(String(t));
// A conversation from users.conversations as our channel_type (fails closed to private).
export const conversationType = (c: Obj): string => (c.is_im ? "im" : c.is_mpim ? "mpim" : c.is_private || c.is_group ? "private" : c.is_channel ? "public" : "private");
// What a channel id says of its kind when the listing that carried the type is not at hand: `D` is a DM; `C` never is.
export const guessType = (channel: string): string | undefined => (channel.startsWith("D") ? "im" : undefined);
const mayBeDm = (type: string | undefined): boolean => type === "im" || type === "mpim" || type === undefined;

export function fullText(m: Obj): string {
  const parts = [str(m.text)];
  // Link unfurls are Slack's previews of a URL in the text, added later by a message_changed: not the message's words.
  for (const a of objs(m.attachments)) if (!a.from_url && !a.is_msg_unfurl) parts.push(str(a.pretext), str(a.title), str(a.text) ?? str(a.fallback));
  for (const f of objs(m.files)) parts.push(str(f.title));
  return parts.filter(Boolean).join("\n");
}

export type Team = { team: string; domain: string };

export function messageRow(team: Team, channel: string, m: Obj, type: string | undefined): Row {
  const t = capText(fullText(m));
  const ts = String(m.ts);
  return {
    team_id: team.team, channel_id: channel, ts, ...(type ? { channel_type: type } : {}), user_id: str(m.user) ?? null, bot_id: str(m.bot_id) ?? null, subtype: str(m.subtype) ?? null,
    text: t.text, text_truncated: t.truncated, thread_ts: str(m.thread_ts) ?? null, source_ts: tsDate(ts), edited_at: tsDate(isObj(m.edited) ? m.edited.ts : undefined), deleted: false, permalink: permalink(channel, ts, team.domain),
  };
}

const tombstoneRow = (team: Team, channel: string, ts: string, type?: string): Row => ({ team_id: team.team, channel_id: channel, ts, ...(type ? { channel_type: type } : {}), text: null, text_truncated: false, deleted: true, permalink: permalink(channel, ts, team.domain) });
export const tombstone = tombstoneRow;

export type Write = { row: Row; tombstone: boolean };

// A Slack message object as its write: a message row, or a tombstone for a deleted thread parent. A pairing code in a
// possible DM keeps its metadata and loses its text.
export function messageWrite(team: Team, channel: string, m: Obj, type: string | undefined, mayBeDirect = mayBeDm(type)): Write {
  if (m.subtype === "tombstone") return { row: tombstoneRow(team, channel, String(m.ts), type), tombstone: true };
  if (mayBeDirect && carriesCode(m)) return { row: { ...messageRow(team, channel, { ...m, text: "" }, type), text: null }, tombstone: false };
  return { row: messageRow(team, channel, m, type), tombstone: false };
}

// One Events API `message` event as its write (an edit updates the row, a delete is a tombstone), or none.
export function eventWrite(body: unknown, team: Team): Write | null {
  const ev = isObj(body) && isObj(body.event) ? body.event : undefined;
  const channel = str(ev?.channel);
  if (!ev || ev.type !== "message" || !channel) return null;
  const type = channelType(ev.channel_type);
  const raw = str(ev.channel_type);
  const mayBeDirect = raw === "im" || raw === "mpim" || raw === undefined;
  if (ev.subtype === "message_deleted") {
    const ts = str(ev.deleted_ts);
    return ts ? { row: tombstoneRow(team, channel, ts, type), tombstone: true } : null;
  }
  // An edit's new text lives under `message`; the DM-ness is the outer event's.
  const m = ev.subtype === "message_changed" ? (isObj(ev.message) ? ev.message : undefined) : ev;
  if (!m || !str(m.ts)) return null;
  return messageWrite(team, channel, m, type, mayBeDirect);
}

// The entry point of messages sent to the instance's own bot: a conversation with it is its own conversation.
export const BOT_ENTRY = "slack:bot";
// The entry point of messages sent to an agent's own Slack app: `slack:app:<app id>`.
export const APP_ENTRY = "slack:app:";

export type Target = { to: string; entry: string };
// What classification reads of the instance: the owner's command DM, and the bots of ours a message may be addressed to.
export type Route = { team?: string; ownerChannel?: string; receiver?: Target; bots?: Record<string, Target>; peers?: Map<string, string>; isBot?: (user: string) => boolean | undefined; observe?: (text: string) => Promise<void> };

const KINDS = new Set(["message", "app_mention"]);
// The owner's task emoji: reacting with it hands a message to Intake.
const TASK_EMOJI = "pushpin";
const SYSTEM_SUBTYPES = new Set(["channel_join", "channel_leave", "group_join", "group_leave"]);
const OWN_SUBTYPES = new Set(["thread_broadcast", "file_share"]);
const CHANNEL_TYPES = new Set(["channel", "group", "public", "private"]);
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const HUMAN = /^[UW][A-Z0-9]{2,}$/;
export const mentionedUsers = (text: string): string[] => [...text.matchAll(MENTION)].map((m) => m[1] ?? "");

// Who a message is addressed to, decided once per message from its text and place (only a person's plain message
// addresses a bot): the owner's command DM nobody, an addressed bot, else nobody.
function addressedTo(ev: Obj, channel: string, text: string, dm: boolean, auths: Obj[], route: Route | undefined): Target | undefined {
  const botAuth = auths.some((a) => a.is_bot === true);
  if (!route || str(ev.subtype) || str(ev.bot_id) || str(ev.app_id) || !HUMAN.test(str(ev.user) ?? "")) return undefined;
  if (dm && channel === route.ownerChannel) return undefined;
  const through = (t: Target): Target => t;
  const receiver = route.receiver;
  if (receiver && dm && botAuth) return through(receiver);
  const bots: Record<string, Target> = { ...(receiver ? Object.fromEntries(auths.flatMap((a) => (a.is_bot === true && typeof a.user_id === "string" ? [[a.user_id, receiver] as const] : []))) : {}), ...route.bots };
  const peer = dm ? route.peers?.get(channel) : undefined;
  const viaPeer = peer ? bots[peer] : undefined;
  if (viaPeer) return through(viaPeer);
  if (dm) return undefined;
  const named = [...text.matchAll(MENTION)].flatMap((m) => {
    const t = bots[m[1] ?? ""];
    return t ? [t] : [];
  });
  const pick = named[0];
  if (pick) return through(pick);
  if (receiver && str(ev.type) === "app_mention") return through(receiver);
  return undefined;
}

// The owner's task emoji added or removed on a message; anyone else's reaction or another emoji is no event.
function reactionEvent(ev: Obj | undefined, owner?: string, team?: string): SourceEvent | null | undefined {
  const kind = str(ev?.type);
  if (kind !== "reaction_added" && kind !== "reaction_removed") return undefined;
  const item = isObj(ev?.item) ? ev.item : undefined;
  const channel = str(item?.channel);
  const ts = str(item?.ts);
  const at = str(ev?.event_ts);
  if (!owner || str(ev?.user) !== owner || str(ev?.reaction) !== TASK_EMOJI || str(item?.type) !== "message" || !channel || !ts || !at) return null;
  return { connection: "slack", resource: channel, id: `${eventId(team, channel, ts)}:${kind}:${at}`, kind, author: owner, text: `:${TASK_EMOJI}: ${kind === "reaction_added" ? "added to" : "removed from"} the message ${ts}`, bot: false, url: permalink(channel, ts) };
}

// The canonical identity of a message event: the Slack team is the namespace, then channel and ts, and an edit adds its own revision
// (`:edit:<edited.ts>`), so every transition is its own key and a live copy and a polled one are the same event whichever account
// delivered it. A planner finds the message in it by `messageOf`.
export const eventId = (team: string | undefined, channel: string, ts: string, edited?: string): string => `${team ? `${team}:` : ""}${channel}:${ts}${edited ? `:edit:${edited}` : ""}`;
const MESSAGE_AT = /([CGD][A-Z0-9]+):(\d{1,12}\.\d{1,8})/;
/** The channel and ts of the message an event id names, wherever the team and an edit revision sit around them. */
export function messageOf(id: string): { channel: string; ts: string } | undefined {
  const m = MESSAGE_AT.exec(id);
  return m?.[1] && m[2] ? { channel: m[1], ts: m[2] } : undefined;
}

// An envelope as a routine's event: messages and mentions with text, bot posts flagged `bot`, system subtypes dropped.
// Its id is the message (channel and ts), so one message delivered as a bot and a user event, or live and by the gap
// sync, is one event. `from_owner` is decided in code from the author alone (the paired owner, no bot marker, a plain
// message).
export function toSourceEvent(body: unknown, owner?: string, route?: Route): SourceEvent | null {
  const outer = isObj(body) && isObj(body.event) ? body.event : undefined;
  const team = (isObj(body) ? str(body.team_id) : undefined) ?? route?.team;
  const reaction = reactionEvent(outer, owner, team);
  if (reaction !== undefined) return reaction;
  // An edit is a message revision of its own: its new text lives under `message`, the place under the outer event.
  const ev = outer?.subtype === "message_changed" && isObj(outer.message) ? { ...outer.message, type: "message", channel: outer.channel, channel_type: outer.channel_type } : outer;
  const kind = str(ev?.type);
  const channel = str(ev?.channel);
  const ts = str(ev?.ts);
  const text = str(ev?.text)?.trim();
  if (!ev || !kind || !KINDS.has(kind) || !channel || !ts || !text) return null;
  const subtype = str(ev.subtype);
  if (subtype && SYSTEM_SUBTYPES.has(subtype)) return null;
  const edit = tsDate(isObj(ev.edited) ? ev.edited.ts : undefined) ? str(isObj(ev.edited) ? ev.edited.ts : undefined) : undefined;
  const dm = ["im", "mpim"].includes(str(ev.channel_type) ?? "");
  const auths = isObj(body) ? objs(body.authorizations) : [];
  const target = addressedTo(ev, channel, text, str(ev.channel_type) === "im", auths, route);
  if (dm && !target && !auths.some((a) => a.is_bot === false)) return null;
  const author = str(ev.user) ?? str(ev.bot_id);
  const bot = subtype === "bot_message" || Boolean(str(ev.bot_id) || str(ev.app_id));
  const type = str(ev.channel_type);
  const inChannel = type ? CHANNEL_TYPES.has(type) : /^[CG]/.test(channel);
  const root = str(ev.thread_ts);
  const thread = inChannel ? (root ?? ts) : root && root !== ts ? root : undefined;
  const namedOwner = Boolean(owner) && new RegExp(`<@${owner}[>|]`).test(text);
  const catchUp = !target && (dm ? channel !== route?.ownerChannel : namedOwner);
  const fromOwner = Boolean(owner) && author === owner && !bot && (!subtype || OWN_SUBTYPES.has(subtype));
  const named = mentionedUsers(text);
  const ownerThread = Boolean(owner) && str(ev.parent_user_id) === owner;
  const otherBot =
    !target && !dm && !bot && HUMAN.test(str(ev.user) ?? "") && author !== owner && (!subtype || OWN_SUBTYPES.has(subtype)) && !namedOwner && !ownerThread && named.some((u) => u !== owner && !route?.bots?.[u] && route?.isBot?.(u) === true);
  const data: Record<string, Json> = { ...(catchUp ? { catch_up: true } : {}), ...(otherBot ? { other_bot: true } : {}) };
  return {
    connection: "slack", resource: channel, id: eventId(team, channel, ts, edit), kind: target ? "message" : kind, ...(author ? { author } : {}), text: text.slice(0, 2000), bot, url: permalink(channel, ts), ...(thread ? { thread } : {}), from_owner: fromOwner,
    ...(target ? { to_agent: target.to, entry: target.entry } : {}), ...(text.length > 2000 ? { truncated: true } : {}), ...(Object.keys(data).length ? { data } : {}),
  };
}

// A workspace without the bot: its polls are the only reader and its conversations are named by team (`resource` `<team>:<channel>`,
// `data.team`), so one open conversation never mixes two workspaces. Its messages map exactly as the bot workspace's.
export type Extra = { team: string; domain: string; name?: string };

// A message as an event: one mapping for the live feed and every poll, so a gap copy and a live copy are one event (same id).
export function messageEvent(m: Obj, channel: string, type: string | undefined, name: string | undefined, o: { ownerId?: string | undefined; route?: Route | undefined; team: Team; extra?: Extra | undefined }): SourceEvent | null {
  const x = o.extra;
  const e = toSourceEvent({ event: { ...m, type: "message", channel, channel_type: type }, authorizations: [{ is_bot: false }], team_id: o.team.team }, o.ownerId, o.route);
  // A workspace without the bot posts only what needs the owner (a DM, a mention of them, their own words) until polls tag what Intake
  // needs per item; the bot workspace's live feed is not filtered here.
  if (!e || (x && e.data?.catch_up !== true && e.from_owner !== true)) return null;
  const named = name && (type === "public" || type === "private") ? { resource_name: `#${name.slice(0, 80)}` } : {};
  const data = { ...e.data, ...(x ? { team: x.team, ...(x.name ? { workspace: x.name } : {}) } : {}), ...named };
  return { ...e, ...(x ? { resource: `${x.team}:${channel}`, url: permalink(channel, String(m.ts), x.domain) } : {}), ...(Object.keys(data).length ? { data } : {}) };
}

export const jsonOf = asJson;
