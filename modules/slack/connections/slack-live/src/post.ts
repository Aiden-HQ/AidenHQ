// slack.post (module.yaml writes.post), the executor side: an agent's slack_post call is a kernel record. plan names
// the agent (from the kernel's requester, never the args) and raises a destination outside the slack_post_channels setting
// (Tier 2 on its merits; the kernel's computeTier reads a plan's raise as the AI reviewer's, so the raise is shown on the card,
// never a tap). A DM is always outside it, because the setting lists channels. execute posts from the instance's bot, headed
// with the agent's name as an AI agent. Never as the owner: only the bot token is used.
import { createHash } from "node:crypto";
import type { Executor } from "./aidenhq-sdk/executor.js";
import { bindings } from "./bind.js";
import { toSlackMrkdwn } from "./mrkdwn.js";
import type { Store } from "./store.js";

export interface PostConfig {
  botToken: string;
  allowed: Set<string>; // channel ids
}
export interface PostArgs {
  channel: string;
  text: string;
  thread_ts?: string | undefined;
}
export type PostResult = { ok: true; channel: string; ts: string; duplicate?: true };

const DUPLICATE_MS = 10 * 60_000;

/** conversations.open: a user id becomes the DM conversation id the post goes to, once, at plan time. */
async function openDm(botToken: string, userId: string): Promise<string> {
  const res = await fetch("https://slack.com/api/conversations.open", {
    method: "POST",
    headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ users: userId }),
  });
  const r = (await res.json().catch(() => ({}))) as { ok?: boolean; channel?: { id?: string }; error?: string };
  if (!r.ok || !r.channel?.id) throw new Error(`Slack couldn't open a DM: ${r.error ?? res.status}`);
  return r.channel.id;
}

/** conversations.info: the channel's shape, and for a DM the user it is with. No channel data, no answer. */
type Info = { ok?: boolean; channel?: { is_private?: boolean; is_group?: boolean; user?: string } };
async function channelInfo(botToken: string, channel: string): Promise<Info> {
  return (await fetch(`https://slack.com/api/conversations.info?${new URLSearchParams({ channel })}`, {
    headers: { authorization: `Bearer ${botToken}` },
  }).then((res) => res.json()).catch(() => ({}))) as Info;
}

/** The user a DM conversation is with, when Slack reports it: what the card names beside the opaque `D…` id. */
async function dmUser(botToken: string, conversationId: string): Promise<string | undefined> {
  const user = (await channelInfo(botToken, conversationId)).channel?.user;
  return typeof user === "string" && /^U[A-Z0-9]{6,}$/.test(user) ? user : undefined;
}

/**
 * Slack's two refusals that can mean "not a member". `not_in_channel` is one. `channel_not_found` is one only when
 * conversations.info shows a private channel, or shows nothing: `groups:read` lists private channels only when the app is a
 * member, so a channel the bot hasn't joined answers channel_not_found there too. A public channel the bot can see is really
 * missing, and keeps the plain refusal.
 */
const MEMBERSHIP_ERRORS = new Set(["channel_not_found", "not_in_channel"]);
async function membershipError(botToken: string, channel: string, error: string): Promise<string | undefined> {
  if (!MEMBERSHIP_ERRORS.has(error)) return undefined;
  const r = await channelInfo(botToken, channel);
  const priv = Boolean(r.ok && (r.channel?.is_private || r.channel?.is_group));
  if (priv || error === "not_in_channel")
    return `Slack refused the post: the bot is not a member of ${priv ? "private " : ""}channel ${channel}; invite it to the channel first`;
  if (!r.ok)
    return `Slack refused the post: the bot can't see channel ${channel}: it may not exist, or the bot isn't a member of it; invite the bot to the channel first`;
  return undefined;
}

/** Posts as the labelled bot; the channel list is the kernel's tier (plan), not a refusal here. */
export async function slackPost(store: Store, cfg: PostConfig, a: PostArgs, caller: { name: string } | undefined, now = Date.now()): Promise<PostResult> {
  if (!caller?.name) throw new Error("slack_post needs a known agent (its run key) to sign the message");
  if (!cfg.botToken) throw new Error("no Slack bot is configured on this instance");
  const key = `post:${createHash("sha256").update(`${a.channel}\n${a.thread_ts ?? ""}\n${a.text}`).digest("hex").slice(0, 32)}`;
  const prev = store.getKv(key);
  if (prev) {
    const p = JSON.parse(prev) as { at: number; ts: string };
    if (now - p.at < DUPLICATE_MS) return { ok: true, channel: a.channel, ts: p.ts, duplicate: true };
  }
  // No special mentions (@channel, @here, @everyone, user groups): an agent never pages a whole channel or team.
  const body = toSlackMrkdwn(noSpecial(a.text), { labelled: true, keepTokens: true });
  const name = noSpecial(caller.name).replace(/[<>*&]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  const res = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.botToken}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: a.channel, text: `*${name}* (AI agent)\n${body}`, unfurl_links: false, ...(a.thread_ts ? { thread_ts: a.thread_ts } : {}) }),
  });
  const r = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string; error?: string };
  if (!r.ok || !r.ts) {
    const membership = r.error ? await membershipError(cfg.botToken, a.channel, r.error) : undefined;
    throw new Error(membership ?? `Slack refused the post: ${r.error ?? res.status}`);
  }
  store.setKv(key, JSON.stringify({ at: now, ts: r.ts }));
  return { ok: true, channel: a.channel, ts: r.ts };
}

/** Strips every `<!…>` token (repeatedly, so nested ones can't reassemble), keeping its visible words; no `<!` survives. */
function noSpecial(t: string): string {
  // Control characters first: one inside `<!here>` would hide it from the strip below while Slack still reads the mention.
  let out = t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/<!([^<>]*)>/g, (_, inner: string) => inner.split("|").pop()!.replace(/^[a-z]+\^\S*$/i, ""));
  }
  return out.replace(/<!/g, "‹!");
}

/** slack_post alone takes DMs: a channel (C/G) or a DM conversation (D), plus a user id (U) that plan resolves to its D id. */
const CHANNEL = /^[CGDU][A-Z0-9]{6,}$/;
/** The post's args as recorded: the call's channel, text and thread, and the agent that heads it (the requester's name). */
export function normalise(a: any, agent: string): PostArgs & { agent: string } {
  if (typeof a?.channel !== "string" || !CHANNEL.test(a.channel)) throw new Error("channel must be a channel id (C…), a DM conversation id (D…) or a user id (U…)");
  if (typeof a?.text !== "string" || !a.text.trim()) throw new Error("the message is empty");
  if (!agent) throw new Error("slack_post needs a known agent (its run key) to sign the message");
  return { channel: a.channel, text: a.text.slice(0, 3000), ...(typeof a.thread_ts === "string" && a.thread_ts ? { thread_ts: a.thread_ts } : {}), agent };
}

export function poster(store: Store, cfg: PostConfig): Executor {
  return {
    async plan(req) {
      const args = normalise(req.args, String(req.requester?.name ?? ""));
      // A DM's D id is opaque, so the card names the person too: the user id the call gave, or the one Slack reports for the DM.
      let dmTo: string | undefined;
      if (args.channel.startsWith("U")) {
        if (!cfg.botToken) throw new Error("no Slack bot is configured on this instance");
        // A user id is not a conversation: open (or reuse) the bot's DM with them and record the D id the post goes to.
        dmTo = args.channel;
        args.channel = await openDm(cfg.botToken, dmTo);
      } else if (args.channel.startsWith("D") && cfg.botToken) {
        dmTo = await dmUser(cfg.botToken, args.channel);
      }
      // A channel bound to this agent is its own: the reviewer reads the post, and the card doesn't mark it as outside.
      const b = bindings(store).get(args.channel);
      const own = !!b && typeof req.requester?.key === "string" && req.requester.key !== "" && b.agent === req.requester.key;
      const outside = !cfg.allowed.has(args.channel) && !own;
      const dm = args.channel.startsWith("D");
      const where = dm
        ? `the bot's DM${dmTo ? ` with Slack user ${dmTo}` : ""} (conversation ${args.channel})${args.thread_ts ? ", in a thread" : ""}`
        : args.thread_ts ? `a thread in ${args.channel}` : args.channel;
      return {
        args,
        targets: { channel: args.channel, ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}) },
        ...(outside ? { raise: { tier: 2 as const, rule: "slack-channel-not-allowed", reason: `${dm ? "DM" : "channel"} ${args.channel} isn't in the slack_post_channels setting` } } : {}),
        card: { where },
      };
    },
    async execute(rec) {
      const a = normalise(rec.args, String(rec.args?.agent ?? ""));
      // The record's args are what plan stored: a U id was resolved there, so one here is a record that skipped plan.
      if (a.channel.startsWith("U")) throw new Error("a user id must be resolved to a DM conversation by plan");
      const r = await slackPost(store, cfg, a, { name: a.agent });
      return { ok: true, text: `Posted to ${r.channel} (ts ${r.ts})${r.duplicate ? ", the same message as 10 minutes ago" : ""}.` };
    },
  };
}
