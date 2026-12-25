import { callingAgent, defineModule, z, type HostApi, type PlanResult, isMap } from "@aidenhq/core-sdk";
import { argsOf, Refused, str } from "./args.ts";
import page from "./page.html" with { type: "text" };
import { appApi, bot, ownerOf, sourceOp } from "./live.ts";
import { ACK_EMOJI, APP_ENTRY, BOT_ENTRY, messageOf } from "./map.ts";
import { wantedAgents } from "./agents.ts";
import { listen } from "./socket.ts";
import { handle } from "./owner.ts";
import { createAgentApp, createApp, updateApp } from "./slack-apps.ts";
import { pairLink, pairStalled } from "./pair.ts";
import { answerReactionSearch } from "./reactions.ts";
import { conversationAudience, userIdentity } from "./identity.ts";
import { channelReadPublic } from "./public-read.ts";
import { questionBlocks, questionButtons, questionWords } from "./question.ts";

// The Slack bot's code on the new core: `slack_post` and `send_notice` are plans the kernel checks and sends over the
// `slack_bot` connection (the pasted xoxb token), the owner's app is created by an owner write on `slack_config` (the
// pasted App Configuration Token). Agents post with `slack_live.post`, which the kernel routes to `slack_bot.slack_post`, then
// `slack_user.post` where Slack proves the bot can't reach the conversation or its token is dead. The owner
// is the kernel's pairing (src/live.ts); the source (src/source.ts) reads Slack and takes its events.

const POST_CHANNEL = /^[CGDU][A-Z0-9]{6,}$/;
const POST_MAX = 3000;

// An agent's post goes out exactly as signed, as Markdown that Slack itself renders (`markdown_text`); a special mention
// (`<!here>`, `<!channel>`, a user group) is refused rather than rewritten, so an agent never pages a whole channel.
// What a post names, checked: the channel, the text and the thread.
function postArgs(input: unknown): { channel: string; text: string; thread: string | undefined } {
  const a = argsOf(input);
  const channel = str(a, "channel") ?? "";
  const text = str(a, "text") ?? "";
  const thread = str(a, "thread_ts");
  if (!POST_CHANNEL.test(channel)) throw new Refused("channel must be a channel id (C… or G…), a DM conversation id (D…) or a user id (U…)");
  if (!text.trim()) throw new Refused("the message is empty");
  if (text.length > POST_MAX + 500) throw new Refused(`the message is over ${POST_MAX} characters`);
  if (/<!/.test(text)) throw new Refused("the message holds a special mention (<!here>, <!channel>, <!everyone> or a user group): agents never page a whole channel; write the names instead");
  if (thread !== undefined && !/^\d{1,12}\.\d{1,8}$/.test(thread)) throw new Refused("thread_ts is a message timestamp, e.g. 1712345678.123456");
  return { channel, text, thread };
}

// The instance's bot posts under the asking agent's own name (`chat:write.customize`), so a summoned or bound reply reads as
// Aria or the Researcher in the channel. The name is the kernel's, never an argument.
async function botPost(input: unknown, ctx: HostApi): Promise<PlanResult> {
  return slackPost(input, (await callingAgent(ctx))?.name.slice(0, 80));
}

// `preview: false` (a reply to someone other than the owner): Slack unfurls no media either, so nothing the text links shows
// more than the words.
export function slackPost(input: unknown, username?: string, o: { preview?: false } = {}): PlanResult {
  const { channel, text, thread } = postArgs(input);
  const json = { "content-type": "application/json; charset=utf-8" };
  const post = (to: unknown) => ({ method: "POST", path: "/chat.postMessage", headers: json, body: { channel: to, markdown_text: text, unfurl_links: false, ...(o.preview === false ? { unfurl_media: false } : {}), ...(username ? { username } : {}), ...(thread ? { thread_ts: thread } : {}) } });
  // A user id: Slack opens (or finds) the bot's DM with that person when the write is sent, after review, and the post
  // goes to the conversation it answers with.
  if (channel.startsWith("U")) return { requests: [{ method: "POST", path: "/conversations.open", headers: json, body: { users: channel } }, post({ $ref: "0#/channel/id" })] };
  return { requests: [post(channel)] };
}

const REACTION = /^[a-z0-9_+'-]{1,50}$/;
const TS = /^\d{1,12}\.\d{1,8}$/;
// The summons' acknowledgement (the router's call: `message` is the event id, which names the team, channel and ts of the message and, for an edit, its revision): the bot reacts on the message. An emoji already there is as good as added (the write's
// `delivered` pattern reads Slack's `already_reacted` as done).
function reactionOf(a: Record<string, unknown>): { channel: string; timestamp: string; name: string } {
  const { channel = "", ts: timestamp = "" } = messageOf(str(a, "message") ?? "") ?? {};
  const name = (str(a, "emoji") ?? ACK_EMOJI).replace(/^:|:$/g, "");
  if (!/^[CGD][A-Z0-9]+$/.test(channel)) throw new Refused("message is a message id, <channel>:<ts>");
  if (!TS.test(timestamp)) throw new Refused("message is a message id, <channel>:<ts>");
  if (!REACTION.test(name)) throw new Refused("emoji is an emoji name, e.g. eyes");
  return { channel, timestamp, name };
}
function addReaction(input: unknown): PlanResult {
  return { requests: [{ method: "POST", path: "/reactions.add", headers: { "content-type": "application/json; charset=utf-8" }, body: reactionOf(argsOf(input)) }] };
}

// The kernel's summoned reply (`sources.slack.summon.reply_by_entry`): the agent's answer in the conversation the summons came in
// by, under the summoning message's thread (a DM's top-level message is answered on the DM). The kernel names the conversation
// and the message; the agent gives only the words, signed by the kernel.
function summonReply(input: unknown, username?: string): PlanResult {
  const a = argsOf(input);
  const { channel = "", ts = "" } = messageOf(str(a, "message") ?? "") ?? {};
  if (!/^[CGD][A-Z0-9]+$/.test(channel) || !TS.test(ts)) throw new Refused("message is a message id, <channel>:<ts>");
  const conversation = (str(a, "conversation") ?? "").split("|");
  if ((conversation[2] ?? "").split(":").at(-1) !== channel) throw new Refused("that message is not in the conversation");
  const thread = conversation[3] || undefined;
  return slackPost({ channel, text: str(a, "text") ?? "", ...(thread ? { thread_ts: thread } : {}) }, username, a.preview === false ? { preview: false } : {});
}
async function botSummonReply(input: unknown, ctx: HostApi): Promise<PlanResult> {
  return summonReply(input, (await callingAgent(ctx))?.name.slice(0, 80));
}

// --- An agent's own Slack app: its bot reacts and posts as itself, through the `slack_app` connection. The account of a write is
// the agent's entry of the secret `slack_agent_apps` (its bot token, sent by the kernel); this hook pins it from who is asking.
// The kernel runs it when the write is decided and again right before it is sent.
const entryOf = (conversation: string) => conversation.split("|")[4] ?? "";
// The owner's own summons are answered from their account. The kernel tries the instance bot's leg first, so the owner also answers
// a `slack:bot` conversation where the bot could not reach it; an agent's own app is that app's alone.
function ownerSummonReply(input: unknown): PlanResult {
  const entry = entryOf(str(argsOf(input), "conversation") ?? "");
  if (entry && entry !== BOT_ENTRY) throw new Refused("a conversation that came in through an agent's own app is answered by that app, not from the owner's account");
  return summonReply(input);
}
// The agent whose own Slack app an entry (`slack:app:<id>`) names, while that app is connected.
async function connectedAgent(ctx: HostApi, entry: string): Promise<string | undefined> {
  const row = entry.startsWith(APP_ENTRY) ? (await ctx.db.query("select agent from agent_apps where app_id = $1 and state = 'connected'", [entry.slice(APP_ENTRY.length)])).rows[0] : undefined;
  return typeof row?.agent === "string" ? row.agent : undefined;
}
async function appArgs(input: unknown, ctx: HostApi) {
  const i = isMap(input) ? input : {};
  // The owner's account answers only the conversation the run's own chat is for (never one the caller names), whatever grant it holds.
  if (i.connection === "slack_user" && i.tool === "summon_reply") {
    const named = (str(isMap(i.args) ? i.args : {}, "conversation") ?? "").split("|");
    const here = z.object({ channel: z.string().nullable(), thread: z.string().nullable(), claimed: z.array(z.string()).default([]) }).safeParse(await ctx.host("task.conversation", {}).catch(() => undefined));
    // A thread chat answers in its own thread; the agent's timeline chat, in one of the DMs it was summoned in (a claim of this very task).
    const ownThread = here.success && !!here.data.channel && here.data.channel === (named[2] ?? "").split(":").at(-1) && (here.data.thread ?? "") === (named[3] ?? "");
    if (!here.success || !(ownThread || (!here.data.channel && here.data.claimed.includes(named.join("|"))))) return { refuse: "that is not the conversation this chat is for" };
    return undefined;
  }
  if (i.connection !== "slack_app") return undefined;
  const refuse = (why: string) => ({ refuse: why });
  const given: Record<string, unknown> = isMap(i.args) ? i.args : {};
  // The account is never one the caller names.
  const { account: _named, ...args } = given;
  let agent: string | undefined;
  if (i.tool === "add_reaction") {
    // The summons' acknowledgement is the kernel's, for the conversation it came in through: an agent never reacts as an app,
    // and the message is in the very conversation whose app is chosen.
    if (ctx.call.ref) return refuse("the kernel sends this acknowledgement; an agent does not");
    const conversation = str(args, "conversation") ?? "";
    const entry = entryOf(conversation);
    agent = await connectedAgent(ctx, entry);
    if (!agent) return refuse("that conversation did not come in through an agent's own Slack app");
    if ((conversation.split("|")[2] ?? "").split(":").at(-1) !== messageOf(str(args, "message") ?? "")?.channel) return refuse("that message is not in the conversation");
  } else if (i.tool === "summon_reply") {
    // The kernel's summoned reply for a conversation that came in through an agent's own app: that app answers, and only for its
    // own agent's task.
    const entry = entryOf(str(args, "conversation") ?? "");
    agent = await connectedAgent(ctx, entry);
    if (!agent) return refuse("that conversation did not come in through an agent's own Slack app that is still connected");
    if ((await callingAgent(ctx))?.key !== agent) return refuse("that conversation's Slack app is another agent's");
  } else if (i.tool === "send_notice") {
    // The kernel's notice into a DM thread this app received: the account is the app its entry names (`slack:app:<id>`), the
    // only bot in that DM. An app with no connected entry refuses, so the reply never falls back to a timeline post.
    const entry = str(args, "entry") ?? "";
    agent = await connectedAgent(ctx, entry);
    if (!agent) return refuse("that thread's Slack app is no longer connected, so nothing can answer it there");
  } else {
    agent = (await callingAgent(ctx))?.key;
    if (!agent) return refuse("only an agent's own call posts as its Slack app");
    // The agent is still listed: a save that took it off the list is honoured at once, before the grant it derived is seeded away.
    if (!(await wantedAgents(ctx).catch((): string[] => [])).includes(agent)) return refuse("your Slack app is no longer listed in slack_agent_apps");
  }
  const row = (await ctx.db.query("select bot_user from agent_apps where agent = $1 and state = 'connected'", [agent])).rows[0];
  const proven = typeof row?.bot_user === "string" ? row.bot_user : undefined;
  if (!proven) return refuse("you have no Slack app of your own that is connected: post with slack_live.post");
  // The write goes as the bot that was proven when it was decided (`as_bot`, recorded with it), and the token the kernel will send
  // is that bot's: a pair replaced with another bot's, even a proven one, sends nothing already approved.
  if (i.recheck === true) {
    if (i.account !== agent) return refuse("this write was filed for another Slack app");
    if (args.as_bot !== proven) return refuse("the Slack app is not the bot this write was approved to go as");
  }
  const now = await appApi(ctx, agent, "auth.test").catch(() => undefined);
  if (str(now ?? {}, "user_id") !== proven) return refuse("the Slack app's bot token is not the one proven for it: the app is checked again shortly");
  return { args: i.recheck === true ? args : { ...args, as_bot: proven }, account: agent };
}

// The words Slack shows in a notification and gives a screen reader, which render no Markdown: links down to their labels, without the marks.
const preview = (md: string) => md.replace(/\[([^\]\n]*)\]\((?:[^\s()]|\([^\s()]*\))*\)/g, "$1").replace(/\*\*|`/g, "");
const markdown = (text: string) => ({ type: "markdown", text });

// One-tap answers on a notice about a task: its options as buttons, each carrying its label, the task and (for an ask) the wait,
// which `owner.ts` turns back into the owner's reply on a press. What the owner sees must be what is sent: a label of printable
// ASCII only (so no look-alike characters), at most Slack's button length, and at most five of them.
const BUTTON_LABEL = /^[\x20-\x7E]{1,75}$/;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function tapBlock(questions: string[], task: unknown, wait: unknown): Record<string, unknown> | undefined {
  if (typeof task !== "string" || !TASK_ID.test(task) || !questions.length || questions.length > 5 || questions.some((q) => !BUTTON_LABEL.test(q.trim()))) return undefined;
  const primary = questions.findIndex((q) => /\(recommended\)/i.test(q));
  return {
    type: "actions",
    elements: questions.map((q, i) => ({
      type: "button",
      action_id: `owner_tap:${i}`,
      text: { type: "plain_text", text: q.trim() },
      value: JSON.stringify({ l: q.trim(), t: task, ...(typeof wait === "string" && wait ? { w: wait } : {}) }),
      ...(i === primary ? { style: "primary" } : {}),
    })),
  };
}

// A notice to the owner's own command channel (the DM the owner paired in), or, when the notice names a thread the owner
// asked in, there: the reply lands in that conversation, never on the channel's main timeline. The words are Markdown that Slack
// renders; options, when a notice has them, read as a list under the words.
async function sendNotice(input: unknown, ctx: HostApi): Promise<PlanResult> {
  const a = argsOf(input);
  const questions = Array.isArray(a.questions) ? a.questions.filter((q): q is string => typeof q === "string") : [];
  // Words that quote a special mention (`<!channel>`) still reach the owner, as text that pages no one.
  const unpaged = (t: string) => t.replace(/<!/g, "< !");
  const words = unpaged(str(a, "text") ?? "");
  // A thread the bot cannot post in is a normal send failure (the notice waits and retries), never a post to the timeline.
  const thread = str(a, "thread");
  // Where a notice goes is the kernel's to name for a reply it composes (a system receipt with no attempt). An agent asking
  // for its own notice never picks a destination: its notices reach the owner's command DM, as every agent notice does.
  if (thread !== undefined && ctx.call.ref) throw new Refused("a threaded notice is only the kernel's: an agent's notice goes to the owner's command DM");
  // A thread that came in through an agent's own app is answered as that app (`slack_app.send_notice`): the instance bot is
  // not in that DM, so it can't post there. The app is the entry's, pinned by the hook, and a dead connection fails loudly.
  const entry = str(a, "entry");
  if (entry !== undefined && !entry.startsWith(APP_ENTRY) && entry !== BOT_ENTRY) throw new Refused("the notice's entry is not one the Slack bot serves");
  if (entry !== undefined && entry.startsWith(APP_ENTRY) && ctx.call.bound?.connection !== "slack_app") throw new Refused("an agent-app thread is answered by that app's own send (`slack_app.send_notice`)");
  if (ctx.call.bound?.connection === "slack_app" && thread === undefined) {
    // An app's notice answers a thread where its own bot received the message; with no thread it would land on a timeline Slack
    // may not let it post in, so it never goes out. A channel the bot is not in then fails as a normal send without one.
    throw new Refused("a Slack app's notice answers a thread, with its channel and thread_ts");
  }
  const channel = thread === undefined ? (await ownerOf(ctx)).channel ?? "" : str(a, "channel") ?? "";
  if (!channel) throw new Refused(thread === undefined ? "no owner is paired with the Slack bot yet" : "a threaded notice names no channel");
  if (!POST_CHANNEL.test(channel)) throw new Refused("the notice's channel is not a Slack channel id");
  if (thread !== undefined && !TS.test(thread)) throw new Refused("the notice's thread is not a Slack message timestamp");
  // A module's question, with its own buttons; the answer to a press is `owner.ts`'s.
  if (isMap(a.question)) {
    const text = str(a, "text") ?? "";
    const blocks = [...questionBlocks(text, a.question), ...questionButtons(a.question)];
    return { requests: [{ method: "POST", path: "/chat.postMessage", headers: { "content-type": "application/json; charset=utf-8" }, body: { channel, text: escaped(questionWords(text, a.question)), blocks, unfurl_links: false, unfurl_media: false } }] };
  }
  const taps = tapBlock(questions, a.task, a.wait);
  const options = unpaged(questions.map((q, i) => `${i + 1}. ${q}`).join("\n"));
  const blocks = [
    ...(a.kind === "alert" ? [{ type: "header", text: { type: "plain_text", text: "🚨 Needs you now" } }] : []),
    markdown(words),
    ...(options ? [markdown(options)] : []),
    ...(taps ? [taps] : []),
  ];
  return { requests: [{ method: "POST", path: "/chat.postMessage", headers: { "content-type": "application/json; charset=utf-8" }, body: { channel, text: preview(options ? `${words}\n${options}` : words), blocks, unfurl_links: false, unfurl_media: false, ...(thread === undefined ? {} : { thread_ts: thread }) } }] };
}

// The fallback words of a message Slack reads for mentions and links: escaped, so they form neither.
const escaped = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// How a question ended, on the message that asked it: the edit takes its buttons off.
async function settleQuestion(input: unknown, ctx: HostApi): Promise<PlanResult> {
  const a = argsOf(input);
  const sent = isMap(a.sent) ? a.sent : {};
  const [text, ended] = [str(a, "text"), str(a, "ended")];
  const channel = str(sent, "channel");
  const ts = str(sent, "ts");
  if (!text || !ended || !isMap(a.question) || !channel || !ts) throw new Refused("a question's end names the message that asked it");
  // Paired anew since: that message is in a DM that is no longer the owner's.
  if ((await ownerOf(ctx)).channel !== channel) throw new Refused("the question was asked in a chat that is no longer the owner's");
  const blocks = [...questionBlocks(text, a.question), { type: "context", elements: [{ type: "plain_text", text: ended, emoji: false }] }];
  return { requests: [{ method: "POST", path: "/chat.update", headers: { "content-type": "application/json; charset=utf-8" }, body: { channel, ts, text: escaped(`${questionWords(text, a.question)}\n\n${ended}`), blocks } }] };
}

// The owner's Slack user id (the account paired with the bot, else the one signed in to the bot's workspace; null until either) and each
// connected workspace with the owner's user id there. An event's identity is its channel and ts inside the team (`ns`), in every workspace,
// so the `prefix` and `resource_prefix` an event id or resource once carried are empty.
async function slackOwner(_input: unknown, ctx: HostApi) {
  const home = await bot(ctx);
  // Only the accounts still connected: a sign-out leaves its learned team behind.
  const live = new Set(z.object({ accounts: z.array(z.string()) }).parse(await ctx.host("sources.accounts", {})).accounts);
  const { rows } = await ctx.db.query("select distinct on (team) team, user_id from teams where account = any($1) order by team, learned_at desc", [[...live]]);
  const signedIn = new Map(rows.map((r) => [String(r.team), r.user_id ? String(r.user_id) : null] as const));
  // The bot's workspace's owner is the paired one, else the account signed in there; the top-level id may fall back to any signed-in account, never a workspace's own.
  const homeUser = (await ownerOf(ctx)).user ?? (home ? signedIn.get(home) : undefined) ?? null;
  const user = homeUser ?? [...signedIn.values()].find((u) => u !== null) ?? null;
  if (home && !signedIn.has(home)) signedIn.set(home, null);
  const workspaces = [...signedIn].sort(([a], [b]) => a.localeCompare(b)).map(([team, id]) => ({ team_id: team, user_id: team === home ? homeUser : id, prefix: "", resource_prefix: "" }));
  return { user_id: user, workspaces };
}

const CHANNEL_ID = { type: "string", pattern: "^[CG][A-Z0-9]{6,}$", description: "a channel id, e.g. C0123ABCD" };
const NOTICE = { type: "object", required: ["kind", "text"], properties: { kind: { type: "string" }, text: { type: "string" }, task: { type: "string" }, questions: { type: "array", items: { type: "string" } }, channel: { type: "string", description: "the channel a threaded reply goes to" }, thread: { type: "string", description: "the thread to reply in: a message timestamp" }, question: { type: "object" } } };
const SETTLE = { type: "object", required: ["text", "ended", "sent", "question"], properties: { text: { type: "string" }, ended: { type: "string" }, page: { type: "string" }, sent: { type: "object" }, question: { type: "object" } } };
// Each tool's description and input schema, as the agents see them.
const APP_INPUT = {
  type: "object" as const,
  properties: {
    part: { type: "string", enum: ["basic", "advanced"], description: "the instance's app: basic is the sign-in app, advanced adds the bot" },
    agent: { type: "object", required: ["key", "name"], properties: { key: { type: "string" }, name: { type: "string", description: "the name the agent's bot shows" } } },
    name: { type: "string" },
    board_url: { type: "string" },
  },
};

// One post's input, for `slack_live.post`'s legs and an agent's own app's `post`.
const POST_INPUT = {
  type: "object" as const,
  required: ["channel", "text"],
  additionalProperties: false,
  properties: {
    channel: { type: "string", pattern: "^[CGDU][A-Z0-9]{6,}$", description: "channel id (C…, G…), DM conversation id (D…) or user id (U…)" },
    text: { type: "string", minLength: 1, maxLength: POST_MAX, description: "the message in Markdown" },
    thread_ts: { type: "string", description: "reply in this thread" },
  },
};

// The agents' post (`slack_live.post`): the kernel passes the post to each leg, and binds `account` to the owner's leg.
const ROUTED_POST_INPUT = {
  ...POST_INPUT,
  properties: {
    ...POST_INPUT.properties,
    account: { type: "string", description: "the Slack sign-in (workspace) your owner's account posts from where the app can't; default: their default sign-in" },
  },
};

const SUMMON_REPLY_INPUT = {
  type: "object" as const,
  required: ["conversation", "message", "text"],
  additionalProperties: false,
  properties: {
    conversation: { type: "string", description: "the summoned conversation (the kernel's key)" },
    message: { type: "string", description: "the summoning message's id, <channel>:<ts>" },
    text: { type: "string", minLength: 1, maxLength: POST_MAX, description: "the message in Markdown" },
    preview: { type: "boolean", description: "false: Slack shows no preview of any link or file in the text (the kernel's reply to someone other than the owner)" },
  },
};
const REACTION_INPUT = {
  type: "object" as const,
  required: ["message"],
  properties: {
    message: { type: "string", description: "the message id, <channel>:<ts>" },
    emoji: { type: "string", description: "an emoji name, default eyes" },
    conversation: { type: "string", description: "the summoned conversation (the kernel's key)" },
    account: { type: "string", description: "the Slack sign-in the summons came through" },
  },
};

const TOOLS = {
  slack_bot: {
    slack_post: {
      description: "slack_live.post's first leg: the post from the instance's bot, under the agent's name. Agents call slack_live.post.",
      input_schema: POST_INPUT,
    },
    send_notice: { description: "A notice to the owner's own Slack DM with the bot, or into a thread the owner asked in (the kernel's notice queue sends these).", input_schema: NOTICE },
    settle_question: { description: "Says on a question's own message how it ended and takes its buttons off (the kernel's notice queue sends these).", input_schema: SETTLE },
    summon_reply: {
      description: "The kernel's own: a summoned agent's answer in the Slack conversation it was summoned in, threaded under the summoning message. Agents never call it; their final message on a summoned task is the reply.",
      input_schema: SUMMON_REPLY_INPUT,
    },
    add_reaction: {
      description: "React on a Slack message as the instance's bot (the kernel's acknowledgement 👀 of a summons that came in through the bot; the bot must be in the conversation). `message` is the message id, <channel>:<ts>.",
      input_schema: REACTION_INPUT,
    },
  },
  slack_user: {
    conversation_audience: {
      description: "The kernel's own: everyone in a summoned Slack conversation of the instance bot's workspace, each with the facts slack_live.user_identity gives, `agent` for this instance's own bots, and `complete` false when the conversation is larger than it lists. The owner's own DM is asked of Slack with the owner's sign-in.",
      input_schema: { type: "object", required: ["conversation"], additionalProperties: false, properties: { conversation: { type: "string", description: "the summoned conversation (the kernel's key)" }, message: { type: "string", description: "the asking message's id" }, account: { type: "string", description: "the Slack sign-in the summons came through" } } },
    },
    add_reaction: {
      description: "React on a Slack message as the owner's own sign-in (the kernel's acknowledgement 👀 of a summons in the owner's own chat). `message` is the message id, <channel>:<ts>.",
      input_schema: REACTION_INPUT,
    },
    summon_reply: {
      description: "The kernel's own: a summoned agent's answer in the Slack conversation the owner summoned it in, posted from the owner's own sign-in (needs the user scope chat:write) and signed, threaded under the summoning message. Agents never call it; their final message in that chat is the reply.",
      input_schema: SUMMON_REPLY_INPUT,
    },
    post: {
      description: "slack_live.post's second leg: the same post from the owner's own sign-in, where Slack turned the bot away. Agents call slack_live.post.",
      input_schema: POST_INPUT,
    },
  },
  slack_app: {
    summon_reply: {
      description: "The kernel's own: a summoned agent's answer in the Slack conversation it was summoned in, threaded under the summoning message. Agents never call it; their final message on a summoned task is the reply.",
      input_schema: SUMMON_REPLY_INPUT,
    },
    add_reaction: {
      description: "React on a Slack message as an agent's own Slack app (the kernel's acknowledgement 👀 of a summons that came in through that app). `message` is the message id, <channel>:<ts>; `conversation` is the summoned conversation's key.",
      input_schema: REACTION_INPUT,
    },
    post: {
      description:
        "Post a message to a Slack channel or a DM as your own Slack app (the bot people reach you through), signed as you: a channel id (C… or G…), a DM conversation id (D…), or a user id (U…), which your app opens a DM with. The AI reviewer reads every post first. Never @channel/@here. Use slack_live.post instead when you have no app of your own.",
      input_schema: POST_INPUT,
    },
  },
  slack_config: {
    create_app: {
      description: "Create the instance's Slack app from the shipped manifest (the owner's setup action); its client id and signing secret are saved for the sign-in.",
      input_schema: { ...APP_INPUT, properties: { part: APP_INPUT.properties.part, name: APP_INPUT.properties.name, board_url: APP_INPUT.properties.board_url } },
    },
    create_agent_app: {
      description: "Create an agent's own Slack app from the shipped manifest (the owner's press on the Slack page).",
      input_schema: { ...APP_INPUT, required: ["agent"], properties: { agent: APP_INPUT.properties.agent } },
    },
    update_app: {
      description: "Bring a Slack app the owner already has up to the shipped manifest, keeping the settings the owner chose (the owner's setup action).",
      input_schema: { ...APP_INPUT, required: ["app_id"], properties: { ...APP_INPUT.properties, app_id: { type: "string", description: "the app's id (A…), on its Basic Information page" } } },
    },
  },
  slack_live: {
    post: {
      description:
        "Post to a Slack channel, thread or DM, signed as you: a channel id (C… or G…), a DM conversation id (D…), or a user id (U…). The instance's app posts where it can; where Slack turns it away (a private channel or DM it isn't in), your owner's own account posts the same words. The AI reviewer reads every post. Never @channel/@here. The outcome (with the message's ts) lands on your task. Pass your task's context in the text.",
      input_schema: ROUTED_POST_INPUT,
    },
    slack_owner: { description: "The owner's Slack user id (U...): whose Slack words are the owner's. The account paired with the bot, else the one signed in to Slack; null until either is done on the board. `workspaces`: each connected workspace's `team_id`, the owner's `user_id` there, (`prefix` and `resource_prefix` are empty: an event is identified by its channel and ts inside its team, in every workspace).", input_schema: { type: "object", properties: {} } },
    channel_read_public: {
      description: "Recent messages of one public channel of this workspace: who wrote (a user id), when (ts) and what. Never a private channel, a DM or a channel shared with another organization. Only for someone you serve.",
      input_schema: { type: "object", required: ["channel"], additionalProperties: false, properties: { channel: { type: "string", pattern: "^C[A-Z0-9]{6,}$", description: "a public channel id, e.g. C0123ABCD" }, limit: { type: "integer", minimum: 1, maximum: 30 } } },
    },
    pair_link: { description: "The link that opens the bot's DM in Slack, where the owner sends the pairing code (the Board's pairing step reads it; this module's own).", input_schema: { type: "object", properties: {} } },
    pair_stalled: {
      description: "What this module can see of why a pairing code sent to the bot has not paired (the Board asks once a code has gone a minute unused; this module's own).",
      input_schema: { type: "object", required: ["since"], additionalProperties: false, properties: { since: { type: "string", description: "when the code was shown (ISO time)" } } },
    },
    user_identity: {
      description: "The kernel's own: whether a Slack user is a member of the instance bot's organisation, a guest, their organisation and (for a member who is no guest) their email, as Slack's users.info says. `ns` is the workspace they were looked up in.",
      input_schema: { type: "object", required: ["user"], additionalProperties: false, properties: { user: { type: "string", description: "a Slack user id, U… or W…" } } },
    },

  },
};

// `hook:answer`: the audience the kernel asks of `slack_user` (bound to the owner's sign-in), and the reaction searches.
async function answer(input: unknown, ctx: HostApi) {
  const i = isMap(input) ? input : {};
  if (i.connection !== "slack_user" || i.tool !== "conversation_audience") return answerReactionSearch(input, ctx);
  try {
    return { result: await conversationAudience(i.args, ctx, typeof i.account === "string" ? i.account : "default") };
  } catch (err) {
    if (err instanceof Refused) return { refuse: err.message };
    throw err;
  }
}

export default defineModule({
  hooks: { tools: () => TOOLS, args: appArgs, answer },
  ops: {
    // `subscriber:slack.<handler>`, the handler the `subscribes` entry names (the owner's presses, src/owner.ts).
    // `page:slack`, the Slack page as an MCP Apps resource.
    page: (rest) => {
      if (rest !== "slack") throw new Refused(`slack has no page ${rest}`);
      return { contents: [{ uri: "ui://slack/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    subscriber: (rest, input, ctx) => handle(rest.startsWith("slack.") ? rest.slice("slack.".length) : rest, input, ctx),
    // `source:slack.<op>`: the source's ops (src/live.ts) and Socket Mode's `listen` (src/socket.ts).
    source: (rest, input, ctx) => (rest.slice(rest.indexOf(".") + 1) === "listen" ? listen(z.object({ account: z.string().min(1), position: z.string().nullable().default(null) }).parse(input), ctx) : sourceOp(rest, input, ctx)),
  },
  plans: {
    slack_bot: { slack_post: botPost, send_notice: sendNotice, settle_question: settleQuestion, add_reaction: addReaction, summon_reply: botSummonReply },
    slack_user: { add_reaction: addReaction, summon_reply: ownerSummonReply, post: (i: unknown) => slackPost(i) },
    slack_app: { post: (i: unknown) => slackPost(i), send_notice: sendNotice, add_reaction: addReaction, summon_reply: (i: unknown) => summonReply(i) },
    slack_config: { create_app: createApp, create_agent_app: createAgentApp, update_app: updateApp },
  },
  tools: {
    slack_live: { slack_owner: slackOwner, pair_link: pairLink, pair_stalled: pairStalled, user_identity: userIdentity, channel_read_public: channelReadPublic },
  },
});
