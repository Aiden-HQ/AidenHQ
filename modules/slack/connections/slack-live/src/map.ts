const KINDS = new Set(["message", "app_mention"]);
// The owner's task emoji: reacting with it hands a message to Intake, whose service opens its task in code.
const TASK_EMOJI = "pushpin";
const SYSTEM_SUBTYPES = new Set(["channel_join", "channel_leave", "group_join", "group_leave"]);

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const rec = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

export function permalink(channel: string, ts: string, domain?: string): string {
  return `https://${domain ? `${domain}.` : ""}slack.com/archives/${channel}/p${ts.replace(".", "")}`;
}

/** An event for the kernel's log (POST /v1/events). `to_agent`/`entry`: the reach path's: an agent key or "*" (the instance bot: route by name, else the chief of staff) and the connector-owned entry-point id (`slack:bot`, `slack:app:<app id>`). `author_name` names the sender; `data.resource_name` the channel, so a reader shows names, never ids; `data.catch_up` marks a DM or a mention of the owner that no bot of ours is addressed in (what Slack Catch-up selects); `data.team`/`data.workspace` name an extra workspace's events (sources.ts `messageEvent`), whose own message from the owner carries `data.from_owner` (triage's authorship signal; the top-level flag stays for the bot workspace's summon path). */
export type SourceEvent = { connection: "slack"; resource: string; id: string; kind: string; author?: string; author_name?: string; data?: { resource_name?: string; catch_up?: true; addressed_away_bot?: true; team?: string; workspace?: string; from_owner?: true }; text: string; bot: boolean; url: string; thread?: string; from_owner?: boolean; to_agent?: string; entry?: string; truncated?: true };

export type Target = { to: string; entry: string };
/** What classification needs to know, read at the call so a pairing, a binding or a new app applies at once. */
export type Route = {
  /** The app whose socket carried the event: a DM to it is addressed to it, and so is its app_mention. */
  receiver?: Target;
  bots?: Record<string, Target>;
  /** Whether a mentioned user id is a bot of this workspace that isn't ours, from src_slack.users: an id with no row is unknown and answers false. */
  awayBot?: (id: string) => boolean;
  bound?: (channel: string) => string | undefined;
  /** The owner's command DM with the instance bot: Aiden's chat, never an addressed message. */
  ownerChannel?: string;
  /** DM channel -> the other person's user id, for the owner's own DMs: one with a bot of ours is addressed to it, whichever socket saw it first. */
  peers?: Map<string, string>;
};
export const BOT_ENTRY = "slack:bot";
// The envelope -> a routine's event: messages and mentions with text, bot posts flagged `bot`, system subtypes dropped. Its id is the message (channel and ts): one message delivered as a bot and a user event is one event.
// `from_owner` (kernel summon path, role kernel.attest-owner) is decided in code from the author alone: the paired owner's user id, no bot or app marker, a plain message (a thread broadcast or file share still counts); never derived from text. `thread` is the conversation's root: a top-level channel message is its own root; in a DM only a reply has one.
const OWN_SUBTYPES = new Set(["thread_broadcast", "file_share"]);
const CHANNEL_TYPES = new Set(["channel", "group", "public", "private"]);
const MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const HUMAN = /^[UW][A-Z0-9]{2,}$/;
/** Who a message is addressed to, decided once per message from its text and place, so the `message` and `app_mention` envelopes (and a gap pass) classify the same. Precedence: the owner's command DM (nobody), a bound channel (a mention of the instance bot goes to the bound agent), an addressed bot (a mention of one of ours, or a DM to one), else nobody. Only a person's plain message addresses a bot. */
function addressedTo(ev: Record<string, unknown>, channel: string, text: string, dm: boolean, auths: { is_bot?: boolean; user_id?: string }[], route: Route | undefined): Target | undefined {
  const botAuth = auths.some((a) => a?.is_bot === true);
  if (!route || str(ev.subtype) || str(ev.bot_id) || str(ev.app_id) || !HUMAN.test(str(ev.user) ?? "")) return undefined;
  if (dm && channel === route.ownerChannel) return undefined;
  const through = (t: Target): Target => {
    const bound = !dm && t.to === "*" ? route.bound?.(channel) : undefined;
    return bound ? { to: bound, entry: t.entry } : t;
  };
  // A DM to a bot is that bot's, whoever else the message names: the app that received it is the one that can answer in it.
  if (route.receiver && dm && botAuth) return through(route.receiver);
  // The receiving app's own bot id is in the envelope's authorizations, so its mention is known before anything is looked up.
  const bots = { ...(route.receiver ? Object.fromEntries(auths.filter((a) => a?.is_bot === true && typeof a.user_id === "string").map((a) => [a.user_id!, route.receiver!])) : {}), ...route.bots };
  // The owner's own DM with a bot of ours (an agent's app): the other party is that bot, whichever app's socket carried it.
  const peer = dm ? route.peers?.get(channel) : undefined;
  if (peer && bots[peer]) return through(bots[peer]!);
  // A DM is with its other party: what it says about a bot is not addressed to it. Elsewhere, a mention of the instance bot comes
  // first (a bound channel's agent gets it whoever else is named), then the first bot named.
  if (dm) return undefined;
  const named = [...text.matchAll(MENTION)].map((m) => bots[m[1]!]).filter((t): t is Target => Boolean(t));
  const pick = named.find((t) => t.to === "*" && route.bound?.(channel)) ?? named[0];
  if (pick) return through(pick);
  if (route.receiver && str(ev.type) === "app_mention") return through(route.receiver);
  return undefined;
}

/** Another person's plain channel message that names another bot and not the owner is that bot's ask: true when one of its mentions is a workspace bot outside `route.bots`. A message the owner wrote, or one naming the owner, is the owner's, whatever else it names. */
function addressedAway(ev: Record<string, unknown>, text: string, dm: boolean, owner: string | undefined, route: Route | undefined): boolean {
  if (!route?.awayBot || dm || str(ev.subtype) || str(ev.bot_id) || str(ev.app_id) || !HUMAN.test(str(ev.user) ?? "")) return false;
  if (owner && str(ev.user) === owner) return false;
  const ids = new Set([...text.matchAll(MENTION)].map((m) => m[1]!));
  if (owner && ids.has(owner)) return false;
  for (const id of ids) if (!route.bots?.[id] && route.awayBot(id)) return true;
  return false;
}

export function toSourceEvent(body: unknown, owner?: string, route?: Route): SourceEvent | null {
  const ev = rec(rec(body)?.event);
  const reaction = reactionEvent(ev, owner);
  if (reaction !== undefined) return reaction;
  const kind = str(ev?.type), channel = str(ev?.channel), ts = str(ev?.ts), text = str(ev?.text)?.trim();
  if (!ev || !kind || !KINDS.has(kind) || !channel || !ts || !text) return null;
  const subtype = str(ev.subtype);
  if (subtype && SYSTEM_SUBTYPES.has(subtype)) return null;
  // A direct message goes only from the owner's own stream (a user authorization): a DM someone sends the bot is the bot's
  // conversation, never a feed a routine reads.
  const dm = ["im", "mpim"].includes(str(ev.channel_type) ?? "");
  const auths = (rec(body)?.authorizations as { is_bot?: boolean; user_id?: string }[] | undefined) ?? [];
  const target = addressedTo(ev, channel, text, str(ev.channel_type) === "im", auths, route);
  if (dm && !target && !auths.some((a) => a?.is_bot === false)) return null;
  const author = str(ev.user) ?? str(ev.bot_id);
  const bot = subtype === "bot_message" || Boolean(str(ev.bot_id) || str(ev.app_id));
  // A reply carries its thread's root ts: whom it addresses and which task it belongs to are the thread's. An app_mention has no
  // channel_type: a channel id starting C or G is a channel.
  const type = str(ev.channel_type);
  const inChannel = type ? CHANNEL_TYPES.has(type) : /^[CG]/.test(channel);
  const root = str(ev.thread_ts);
  const thread = inChannel ? (root ?? ts) : root && root !== ts ? root : undefined;
  const catchUp = !target && (dm ? channel !== route?.ownerChannel : Boolean(owner) && new RegExp(`<@${owner}[>|]`).test(text));
  // Only a message not addressed to one of ours can be another bot's ask: a mention of our bot keeps today's `to_agent`/`held`.
  const away = !target && addressedAway(ev, text, dm, owner, route);
  const fromOwner = Boolean(owner) && author === owner && !bot && (!subtype || OWN_SUBTYPES.has(subtype));
  const data = { ...(catchUp ? { catch_up: true as const } : {}), ...(away ? { addressed_away_bot: true as const } : {}) };
  return { connection: "slack", resource: channel, id: `${channel}:${ts}`, kind: target ? "message" : kind, ...(author ? { author } : {}), text: text.slice(0, 2000), bot, url: permalink(channel, ts), ...(thread ? { thread } : {}), from_owner: fromOwner, ...(target ? { to_agent: target.to, entry: target.entry } : {}), ...(text.length > 2000 ? { truncated: true as const } : {}), ...(Object.keys(data).length ? { data } : {}) };
}

// The owner's task emoji added or removed on a message (kind reaction_added / reaction_removed, the message's permalink); anyone else's reaction or another emoji is no event. The id carries event_ts so a re-pin is a new event.
function reactionEvent(ev: Record<string, unknown> | undefined, owner?: string): SourceEvent | null | undefined {
  const kind = str(ev?.type);
  if (kind !== "reaction_added" && kind !== "reaction_removed") return undefined;
  const item = rec(ev?.item), channel = str(item?.channel), ts = str(item?.ts), at = str(ev?.event_ts);
  if (!owner || str(ev?.user) !== owner || str(ev?.reaction) !== TASK_EMOJI || str(item?.type) !== "message" || !channel || !ts || !at) return null;
  return { connection: "slack", resource: channel, id: `${channel}:${ts}:${kind}:${at}`, kind, author: owner, text: `:${TASK_EMOJI}: ${kind === "reaction_added" ? "added to" : "removed from"} the message ${ts}`, bot: false, url: permalink(channel, ts) };
}
