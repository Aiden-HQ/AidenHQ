// Who a Slack person is to the instance, as Slack itself says (users.info, read with the instance bot's token): a member of the
// bot's own organisation (its workspace, or its Enterprise Grid), a guest, or neither. The kernel's identity source
// (`connections.slack.identity`) and a summons' audience (`sources.slack.summon.audience`) read these; nothing here decides who
// may do what. Every answer is cached for a short while, so a busy conversation costs one lookup per person.
import { Refused } from "./args.ts";
import { recall, remember } from "./cache.ts";
import { appApi, botCall, envFor, ownerOf, type Host } from "./live.ts";
import { APP_ENTRY, isObj, str, type Obj } from "./map.ts";
import { SlackError } from "./source.ts";

/** How long one person's facts are reused: on top of the kernel's own freshness, so a change at Slack shows within both. */
export const FACTS_TTL_MS = 10 * 60_000;
/** The most members an audience lists; a larger conversation is reported incomplete (an unlisted member is `anyone`). */
const AUDIENCE_MAX = 200;

const USER = /^[UW][A-Z0-9]{2,30}$/;
type Home = { team: string; org: string };
export type Facts = { member: boolean; guest: boolean; org: string | null; email: string | null; ns: string };

/**
 * One users.info `user` as facts, against the bot's home: a member is a person (no bot, not deleted, not a stranger from a
 * shared channel) of the home's organisation; a guest is a single- or multi-channel guest. The email is kept only for a member
 * who is no guest. No user (Slack does not know them) is no member.
 */
export function factsOf(user: Obj | undefined, home: Home): Facts {
  const none: Facts = { member: false, guest: false, org: null, email: null, ns: home.team };
  if (!user) return none;
  const enterprise = isObj(user.enterprise_user) ? str(user.enterprise_user.enterprise_id) : undefined;
  const org = enterprise ?? str(user.enterprise_id) ?? str(user.team_id) ?? null;
  const person = user.deleted !== true && user.is_bot !== true && user.is_app_user !== true && user.is_stranger !== true && str(user.id) !== "USLACKBOT";
  const member = person && org !== null && org === home.org;
  // A guest unless Slack says outright it is neither kind: a user object that leaves either flag out is no proof.
  const guest = !(user.is_restricted === false && user.is_ultra_restricted === false);
  const profile = isObj(user.profile) ? user.profile : {};
  return { member, guest, org, email: member && !guest ? (str(profile.email) ?? null) : null, ns: home.team };
}

// The bot's workspace and its organisation (the Grid's id when the workspace is in one).
async function homeOf(ctx: Host): Promise<Home> {
  const known = recall<Home>("identity-home");
  if (known) return known;
  const me = await botCall(ctx, "auth.test");
  const team = str(me.team_id);
  if (!team) throw new Refused("the instance's Slack bot has no workspace: install it to verify who people are");
  return remember("identity-home", { team, org: str(me.enterprise_id) ?? team }, Date.now() + FACTS_TTL_MS);
}

async function lookUp(ctx: Host, home: Home, user: string): Promise<Facts> {
  const key = `facts:${home.team}:${user}`;
  const known = recall<Facts>(key);
  if (known) return known;
  let got: Obj | undefined;
  try {
    const r = await botCall(ctx, "users.info", { user });
    // An answer about anyone but the person asked is no answer.
    if (!isObj(r.user) || str(r.user.id) !== user) throw new Error(`slack users.info answered for someone other than ${user}`);
    got = r.user;
  } catch (err) {
    // Only Slack saying it knows no such person is an answer (no member); any other failure is no answer at all.
    if (!(err instanceof SlackError && (err.code === "user_not_found" || err.code === "user_not_visible"))) throw err;
  }
  return remember(key, factsOf(got, home), Date.now() + FACTS_TTL_MS);
}

/** `slack_live.user_identity`: one person's facts (the kernel's identity source). */
export async function userIdentity(input: unknown, ctx: Host): Promise<Facts> {
  const user = isObj(input) ? str(input.user) : undefined;
  if (!user || !USER.test(user)) throw new Refused("user is a Slack user id, U… or W…");
  return lookUp(ctx, await homeOf(ctx), user);
}

type AudienceMember = Facts & { subject: string; agent: boolean };

/**
 * `slack_user.conversation_audience`: everyone in a summoned conversation (the kernel's key, `slack|<team>|<channel>|…`), each with
 * their facts, and whether that is all of them. Our own bots are `agent`. Only the bot's own workspace is read: elsewhere it
 * refuses, and the kernel keeps no audience. The owner's own direct message is the owner and the one other person in it.
 */
export async function conversationAudience(input: unknown, ctx: Host, account = "default"): Promise<{ members: AudienceMember[]; complete: boolean; whole: boolean }> {
  const parts = (isObj(input) ? (str(input.conversation) ?? "") : "").split("|");
  const team = parts[1] ?? "";
  const channel = (parts[2] ?? "").split(":").at(-1) ?? "";
  if (parts[0] !== "slack" || !team || !/^[CGD][A-Z0-9]+$/.test(channel)) throw new Refused("conversation is a summoned Slack conversation's key");
  const home = await homeOf(ctx);
  if (team !== home.team) throw new Refused("only the instance bot's own workspace can say who is in a conversation");
  const entry = parts[4] ?? "";
  const read = entry === "" && channel.startsWith("D") ? { ids: await ownerDm(ctx, account, home, channel), complete: true, closed: true } : await memberIds(ctx, channel, entry);
  const { ids } = read;
  let complete = read.complete;
  const ours = await ourBots(ctx);
  const listed: AudienceMember[] = [];
  for (const id of ids.slice(0, AUDIENCE_MAX)) {
    // Someone the list names in a shape this reads as nobody makes the list incomplete, never shorter.
    if (!USER.test(id)) {
      complete = false;
      continue;
    }
    listed.push({ subject: id, agent: ours.has(id), ...(ours.has(id) ? { member: false, guest: false, org: null, email: null, ns: home.team } : await lookUp(ctx, home, id)) });
  }
  const all = complete && ids.length <= AUDIENCE_MAX;
  return { members: listed, complete: all, whole: all && read.closed };
}

/**
 * The owner's own direct message (no entry: it came in on the owner's sign-in, where no bot of ours is), asked of Slack with that
 * sign-in (this call is bound to it): the sign-in must be the paired owner in the bot's workspace, and the conversation a one-to-one
 * DM; its members are then the owner and the one person Slack names as its other side. Anything else is no answer.
 */
async function ownerDm(ctx: Host, account: string, home: Home, channel: string): Promise<string[]> {
  const owner = (await ownerOf(ctx)).user;
  const api = envFor(ctx, account).api;
  // Both asked now, not from a cache: the bot's workspace (where the owner is paired) and who this sign-in is.
  const [bot, me] = await Promise.all([botCall(ctx, "auth.test"), api("auth.test")]);
  if (!owner || str(bot.team_id) !== home.team || str(me.team_id) !== home.team || str(me.user_id) !== owner) throw new Refused("the owner's Slack sign-in here is not the paired owner in the bot's workspace");
  const info = (await api("conversations.info", { channel })).channel;
  const peer = isObj(info) ? str(info.user) : undefined;
  if (!isObj(info) || info.id !== channel || info.is_im !== true || !peer || !USER.test(peer) || peer === owner) throw new Refused("that conversation is not a direct message between the owner and one other person");
  return [owner, peer];
}

// Everyone `conversations.members` lists, read as the instance's bot, or as the agent app a conversation came in through (it
// may be one only that app's bot is in).
async function memberIds(ctx: Host, channel: string, entry: string): Promise<{ ids: string[]; complete: boolean; closed: boolean }> {
  const app = entry.startsWith(APP_ENTRY) ? (await ctx.db.query("select agent from mod_slack.agent_apps where app_id = $1 and state = 'connected'", [entry.slice(APP_ENTRY.length)])).rows[0] : undefined;
  const agent = typeof app?.agent === "string" ? app.agent : undefined;
  if (entry.startsWith(APP_ENTRY) && !agent) throw new Refused("that conversation's Slack app is no longer connected");
  const api = (method: string, params: Record<string, string>) => (agent ? appApi(ctx, agent, method, params) : botCall(ctx, method, params));
  // Closed: only its members can read it (a DM, a group DM, a private channel), so the list is the whole readership. A public
  // channel, or one Slack won't describe, is not.
  // ignore: a conversation Slack won't describe is read as open, never as closed
  const info = await api("conversations.info", { channel }).then((r) => r.channel, () => undefined);
  // A Slack Connect channel may be private here and public in another workspace that shares it: only one Slack says is shared
  // with no one (nor about to be) counts.
  const unshared = isObj(info) && info.is_ext_shared === false && info.is_pending_ext_shared === false;
  const closed = isObj(info) && info.id === channel && (info.is_im === true || info.is_mpim === true || (info.is_private === true && unshared));
  const ids: string[] = [];
  let cursor = "";
  for (;;) {
    const page = await api("conversations.members", { channel, limit: "200", ...(cursor ? { cursor } : {}) });
    // A page without its list is no answer: a list read as empty would look complete.
    if (!Array.isArray(page.members)) throw new Error("slack conversations.members answered without members");
    // An entry that is no id string is someone the list can't name: it stays in the count, so the audience reads incomplete.
    for (const u of page.members) ids.push(typeof u === "string" ? u : "");
    cursor = isObj(page.response_metadata) ? (str(page.response_metadata.next_cursor) ?? "") : "";
    if (ids.length > AUDIENCE_MAX) return { ids, complete: false, closed };
    if (!cursor) return { ids, complete: true, closed };
  }
}

// The instance's own bot and every agent app's bot: the agents in a conversation.
async function ourBots(ctx: Host): Promise<Set<string>> {
  // ignore: without the bot's own id it is listed as a member like any other (no facts, so `anyone`): never wider
  const me = await botCall(ctx, "auth.test").catch(() => undefined);
  const apps = (await ctx.db.query("select bot_user from mod_slack.agent_apps")).rows.map((r) => String(r.bot_user));
  return new Set([...(me && str(me.user_id) ? [String(me.user_id)] : []), ...apps]);
}
