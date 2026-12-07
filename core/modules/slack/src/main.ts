import { defineModule, type HostApi, type PlanResult } from "@aidenhq/core-sdk";
import { MANIFESTS } from "./app-manifests.ts";
import { toSlackMrkdwn } from "./mrkdwn.ts";
import { handle } from "./owner.ts";

// The Slack bot's code on the new core: `slack_post` and `send_notice` are plans the kernel checks and sends over the
// `slack_bot` connection (the pasted xoxb token), the owner's app is created by an owner write on `slack_config` (the
// pasted App Configuration Token), and the bound channels' context and memory live in the module's own schema. Socket
// Mode, events, `/aiden` and pairing are phase 4's: they fill `owner` and `bindings`.

const POST_CHANNEL = /^[CGDU][A-Z0-9]{6,}$/;
const BOUND_CHANNEL = /^[CG][A-Z0-9]{6,}$/;
const POST_MAX = 3000;
const NOTE_MAX = 2048;
const NOTICE_SECTION_MAX = 2900;

class Refused extends Error {}
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (a: Record<string, unknown>, k: string): string | undefined => (typeof a[k] === "string" ? String(a[k]) : undefined);
const argsOf = (v: unknown): Record<string, unknown> => {
  if (!isMap(v)) throw new Refused("the arguments must be an object");
  return v;
};

// An agent's post goes out exactly as signed: Slack reads the agent's markdown as mrkdwn, and a special mention
// (`<!here>`, `<!channel>`, a user group) is refused rather than rewritten, so an agent never pages a whole channel.
function slackPost(input: unknown): PlanResult {
  const a = argsOf(input);
  const channel = str(a, "channel") ?? "";
  const text = str(a, "text") ?? "";
  const thread = str(a, "thread_ts");
  if (!POST_CHANNEL.test(channel)) throw new Refused("channel must be a channel id (C… or G…), a DM conversation id (D…) or a user id (U…)");
  if (!text.trim()) throw new Refused("the message is empty");
  if (text.length > POST_MAX + 500) throw new Refused(`the message is over ${POST_MAX} characters`);
  if (/<!/.test(text)) throw new Refused("the message holds a special mention (<!here>, <!channel>, <!everyone> or a user group): agents never page a whole channel; write the names instead");
  if (thread !== undefined && !/^\d{1,12}\.\d{1,8}$/.test(thread)) throw new Refused("thread_ts is a message timestamp, e.g. 1712345678.123456");
  const json = { "content-type": "application/json; charset=utf-8" };
  const post = (to: unknown) => ({ method: "POST", path: "/chat.postMessage", headers: json, body: { channel: to, text, unfurl_links: false, ...(thread ? { thread_ts: thread } : {}) } });
  // A user id: Slack opens (or finds) the bot's DM with that person when the write is sent, after review, and the post
  // goes to the conversation it answers with.
  if (channel.startsWith("U")) return { requests: [{ method: "POST", path: "/conversations.open", headers: json, body: { users: channel } }, post({ $ref: "0#/channel/id" })] };
  return { requests: [post(channel)] };
}

const alertBlocks = (text: string) => [
  { type: "header", text: { type: "plain_text", text: "🚨 Needs you now" } },
  { type: "section", text: { type: "mrkdwn", text: text.slice(0, NOTICE_SECTION_MAX) } },
];

// A notice to the owner's own command channel (the DM phase 4's pairing records). Agent text is escaped to a small
// mrkdwn subset, so it can't form links, mentions or broadcasts; options, when a notice has them, read as a list.
async function sendNotice(input: unknown, ctx: HostApi): Promise<PlanResult> {
  const a = argsOf(input);
  const { rows } = await ctx.db.query("select channel from owner limit 1");
  const channel = rows[0] && typeof rows[0].channel === "string" ? rows[0].channel : "";
  if (!channel) throw new Refused("no owner is paired with the Slack bot yet");
  const questions = Array.isArray(a.questions) ? a.questions.filter((q): q is string => typeof q === "string") : [];
  const words = [str(a, "text") ?? "", ...questions.map((q, i) => `${i + 1}. ${q}`)].join("\n");
  const text = toSlackMrkdwn(words);
  const body = a.kind === "alert" ? { channel, text, blocks: alertBlocks(text) } : { channel, text };
  return { requests: [{ method: "POST", path: "/chat.postMessage", headers: { "content-type": "application/json; charset=utf-8" }, body: { ...body, unfurl_links: false, unfurl_media: false } }] };
}

/** The instance's slug for an app's names: lowercased, outside `a-z0-9-` becomes `-`. */
const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
const BOT_NAME_MAX = 21;
const APP_NAME_MAX = 35;

/** The manifest for the owner's new app, with the instance's own names so several AidenHQ bots in one workspace don't all want `@AidenHQ` (Slack fixes the handle at first install). */
function named(manifest: Record<string, unknown>, slug: string): Record<string, unknown> {
  if (!slug) return manifest;
  const appSlug = slug.slice(0, APP_NAME_MAX - "AidenHQ ()".length).replace(/-+$/, "");
  const bot = `aidenhq-${slug}`.slice(0, BOT_NAME_MAX).replace(/[-_.]+$/, "");
  const display = isMap(manifest.display_information) ? manifest.display_information : {};
  const features = isMap(manifest.features) ? manifest.features : undefined;
  const botUser = features && isMap(features.bot_user) ? features.bot_user : undefined;
  return {
    ...manifest,
    display_information: { ...display, name: `AidenHQ (${appSlug})` },
    ...(features ? { features: { ...features, ...(botUser ? { bot_user: { ...botUser, display_name: bot } } : {}) } } : {}),
  };
}

// The owner's app, made from the shipped manifest: `basic` is the sign-in app, `advanced` adds the bot. The board's
// callback joins the loopback redirect when the board has an https address.
function createApp(input: unknown): PlanResult {
  const a = argsOf(input);
  const part = a.part === "advanced" ? "advanced" : a.part === "basic" ? "basic" : undefined;
  if (!part) throw new Refused("part is basic (the sign-in app) or advanced (with the bot)");
  let manifest: Record<string, unknown> = named(structuredClone(MANIFESTS[part]), slugOf(str(a, "name") ?? ""));
  const board = str(a, "board_url");
  if (board) {
    if (!URL.canParse(board) || new URL(board).protocol !== "https:") throw new Refused("board_url is the board's https address");
    const oauth = isMap(manifest.oauth_config) ? manifest.oauth_config : {};
    const urls = Array.isArray(oauth.redirect_urls) ? oauth.redirect_urls : [];
    manifest = { ...manifest, oauth_config: { ...oauth, redirect_urls: [...urls, `${new URL(board).origin}/slack/callback`] } };
  }
  return { requests: [{ method: "POST", path: "/apps.manifest.create", headers: { "content-type": "application/json; charset=utf-8" }, body: { manifest: JSON.stringify(manifest) } }] };
}

/** The bound channel's agent is the caller's: phase 4's `/aiden assign-channel` records the binding. */
async function boundToCaller(ctx: HostApi, channel: string): Promise<void> {
  if (!BOUND_CHANNEL.test(channel)) throw new Refused("channel must be a channel id, e.g. C0123ABCD");
  const agent = ctx.call.ref?.agent;
  const { rows } = await ctx.db.query("select 1 from bindings where channel = $1 and agent = $2", [channel, agent ?? ""]);
  if (!agent || !rows[0]) throw new Refused(`${channel} isn't a channel assigned to you`);
}

async function memoryOf(ctx: HostApi, channel: string): Promise<{ note: string; revision: number; updated_at: string | null; task: string | null }> {
  const { rows } = await ctx.db.query("select note, revision, updated_at, task from channel_memory where channel = $1", [channel]);
  const r = rows[0];
  return r ? { note: String(r.note), revision: Number(r.revision), updated_at: r.updated_at ? String(r.updated_at) : null, task: r.task ? String(r.task) : null } : { note: "", revision: 0, updated_at: null, task: null };
}

const SlackAnswer = (v: unknown): { ok: boolean; error?: string; messages: unknown[] } => {
  const m = isMap(v) ? v : {};
  return { ok: m.ok === true, ...(typeof m.error === "string" ? { error: m.error } : {}), messages: Array.isArray(m.messages) ? m.messages : [] };
};

async function channelContext(input: unknown, ctx: HostApi) {
  const a = argsOf(input);
  const channel = str(a, "channel") ?? "";
  await boundToCaller(ctx, channel);
  const thread = str(a, "thread_ts");
  const limit = typeof a.limit === "number" && a.limit >= 1 ? Math.min(Math.floor(a.limit), 100) : 30;
  const q = new URLSearchParams({ channel, limit: String(limit), ...(thread ? { ts: thread } : {}) });
  const res = await ctx.http.fetch({ url: `https://slack.com/api/${thread ? "conversations.replies" : "conversations.history"}?${q}`, secret: LIVE_BOT });
  const r = SlackAnswer(JSON.parse(res.body || "{}"));
  if (!r.ok) throw new Refused(`Slack refused: ${r.error ?? res.status} (the bot must be a member of the channel)`);
  const messages = r.messages
    .filter(isMap)
    .map((m) => ({ ts: String(m.ts ?? ""), from: String(m.user ?? m.bot_id ?? ""), text: String(m.text ?? "") }))
    .sort((x, y) => Number(x.ts) - Number(y.ts));
  return { channel, ...(thread ? { thread_ts: thread } : {}), messages, memory: await memoryOf(ctx, channel) };
}

// The bound agent's note on its channel: one write replaces it, and a stale base_revision is refused, so two runs
// can't overwrite each other's notes unseen. The write runs once per effect key.
async function channelMemory(input: unknown, ctx: HostApi) {
  const a = argsOf(input);
  const channel = str(a, "channel") ?? "";
  const note = str(a, "note");
  const base = a.base_revision;
  if (note === undefined) throw new Refused("note must be text (empty clears it)");
  if (new TextEncoder().encode(note).length > NOTE_MAX) throw new Refused(`the note is over ${NOTE_MAX} bytes: rewrite it shorter`);
  if (typeof base !== "number" || !Number.isInteger(base) || base < 0) throw new Refused("base_revision is the revision you read (0 when there is no note yet)");
  await boundToCaller(ctx, channel);
  return ctx.db.tx(async (q) => {
    // The write lands only on the revision it was read from: of two first notes (both from 0) one inserts, the other is stale.
    const task = ctx.call.ref?.task ?? null;
    const { rowCount } = base === 0
      ? await q.query("insert into channel_memory (channel, note, revision, updated_at, task) values ($1, $2, 1, now(), $3) on conflict (channel) do nothing", [channel, note, task])
      : await q.query("update channel_memory set note = $2, revision = $3 + 1, updated_at = now(), task = $4 where channel = $1 and revision = $3", [channel, note, base, task]);
    if (!rowCount) {
      const { rows } = await q.query("select revision from channel_memory where channel = $1", [channel]);
      throw new Refused(`stale: the note is at revision ${rows[0] ? Number(rows[0].revision) : 0}, you wrote from ${base}; read slack_channel_context again and rewrite`);
    }
    return { channel, revision: base + 1 };
  });
}

async function slackOwner(_input: unknown, ctx: HostApi) {
  const { rows } = await ctx.db.query("select user_id from owner limit 1");
  return { user_id: rows[0] && typeof rows[0].user_id === "string" ? rows[0].user_id : null };
}

const CHANNEL_ID = { type: "string", pattern: "^[CG][A-Z0-9]{6,}$", description: "a channel id, e.g. C0123ABCD" };
const NOTICE = { type: "object", required: ["kind", "text"], properties: { kind: { type: "string" }, text: { type: "string" }, task: { type: "string" }, questions: { type: "array", items: { type: "string" } } } };
// Each tool's description and input schema, as the agents see them.
const TOOLS = {
  slack_bot: {
    slack_post: {
      description:
        "Post a message to a Slack channel or a DM from the instance's bot, signed as you: a channel id (C… or G…), a DM conversation id (D…), or a user id (U…), which the bot opens a DM with. The AI reviewer reads every post first. Never as the owner, never @channel/@here. The outcome (with the message's ts) lands on your task; read a reply in a channel with the Slack read tools (thread_ts = that ts). Pass your current task's context in the text.",
      input_schema: {
        type: "object",
        required: ["channel", "text"],
        additionalProperties: false,
        properties: {
          channel: { type: "string", pattern: "^[CGDU][A-Z0-9]{6,}$", description: "channel id (C…, G…), DM conversation id (D…) or user id (U…)" },
          text: { type: "string", minLength: 1, maxLength: POST_MAX, description: "Slack mrkdwn" },
          thread_ts: { type: "string", description: "reply in this thread" },
        },
      },
    },
    send_notice: { description: "A notice to the owner's own Slack DM with the bot (the kernel's notice queue sends these).", input_schema: NOTICE },
  },
  slack_config: {
    create_app: {
      description: "Create the owner's Slack app from the shipped manifest (the owner's setup action).",
      input_schema: { type: "object", required: ["part"], properties: { part: { type: "string", enum: ["basic", "advanced"] }, name: { type: "string" }, board_url: { type: "string" } } },
    },
  },
  slack_live: {
    slack_owner: { description: "The owner's Slack user id (U…): whose Slack words are the owner's. null until the owner pairs with the bot.", input_schema: { type: "object", properties: {} } },
    slack_channel_context: {
      description:
        "Read the recent messages of a Slack channel assigned to you, or one thread of it (thread_ts), for context on a task that came from there. Refuses any other channel. Also returns the channel's memory note, with its revision. You are woken only when someone @mentions the bot; use this to read what else was said.",
      input_schema: { type: "object", required: ["channel"], additionalProperties: false, properties: { channel: CHANNEL_ID, thread_ts: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } } },
    },
    channel_memory: {
      description:
        "Replace the short note you keep about a Slack channel assigned to you (at most 2 KB). Read it, with its revision, from slack_channel_context; pass that revision as base_revision (0 when there is no note). A stale revision is refused: read again and rewrite. An empty note clears it.",
      input_schema: { type: "object", required: ["channel", "note", "base_revision"], additionalProperties: false, properties: { channel: CHANNEL_ID, note: { type: "string", maxLength: NOTE_MAX }, base_revision: { type: "integer", minimum: 0 } } },
    },
  },
};

const LIVE_BOT = "slack_live_bot_token";

export default defineModule({
  hooks: { tools: () => TOOLS },
  ops: {
    // `subscriber:slack.<handler>`, the handler the `subscribes` entry names (the owner's presses, src/owner.ts).
    subscriber: (rest, input, ctx) => handle(rest.startsWith("slack.") ? rest.slice("slack.".length) : rest, input, ctx),
  },
  plans: {
    slack_bot: { slack_post: slackPost, send_notice: sendNotice },
    slack_config: { create_app: createApp },
  },
  tools: {
    slack_live: { slack_owner: slackOwner, slack_channel_context: channelContext, channel_memory: channelMemory },
  },
});
