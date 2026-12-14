import { isObj } from "./map.ts";
import { Refused, str } from "./args.ts";
import { botCall, botIdentity, type Host } from "./live.ts";
import type { HostApi } from "@aidenhq/core-sdk";

// `slack_live.channel_read_public`: the representative's view of the workspace's shared facts. It reads only a public channel
// of the instance bot's own workspace (never a private channel, a DM, a group DM or a channel shared with another
// organization), with the bot's token, and answers its recent messages: who wrote, when and what. Only a call
// the kernel made for someone the owner's agent serves reaches it (`ctx.call.outside`).

const CHANNEL = /^C[A-Z0-9]{6,}$/;
const MAX_MESSAGES = 30;
const TEXT_CHARS = 1_500;

export async function channelReadPublic(input: unknown, ctx: HostApi): Promise<unknown> {
  const o = ctx.call.outside;
  if (!o) throw new Refused("channel_read_public answers someone the owner's agent serves; the owner's own runs read Slack with the slack tools");
  const a = isObj(input) ? input : {};
  const channel = str(a, "channel") ?? "";
  const limit = typeof a.limit === "number" && Number.isInteger(a.limit) ? Math.min(Math.max(a.limit, 1), MAX_MESSAGES) : 15;
  if (!CHANNEL.test(channel)) throw new Refused("channel is a public channel id (C…)");
  return readPublic(ctx, channel, limit, o.principal);
}

async function readPublic(ctx: Host, channel: string, limit: number, asker: { subject: { issuer: string }; team: boolean }) {
  const home = await botIdentity(ctx);
  if (!home) throw new Refused("the workspace's Slack app isn't connected");
  // Only a verified member of the bot's own workspace reads its channels (an issuer is `<connection>:<team id>`).
  if (!asker.team || asker.subject.issuer.split(":").at(-1) !== home.team) throw new Refused("not_member: only a member of this workspace reads its channels");
  const info = await botCall(ctx, "conversations.info", { channel });
  const c = isObj(info.channel) ? info.channel : {};
  const shared = c.is_ext_shared === true || c.is_org_shared === true || c.is_shared === true || c.is_pending_ext_shared === true;
  const teams = Array.isArray(c.shared_team_ids) ? c.shared_team_ids : [];
  if (c.is_channel !== true || c.is_private === true || c.is_im === true || c.is_mpim === true || shared || (str(c, "context_team_id") ?? home.team) !== home.team || teams.some((t) => t !== home.team)) {
    throw new Refused("not_public: that is not a public channel of this workspace");
  }
  // A channel's history only: Slack answers a channel thread's replies to a user's token, never the bot's.
  const page = await botCall(ctx, "conversations.history", { channel, limit: String(limit) });
  const raw = Array.isArray(page.messages) ? page.messages.filter(isObj) : [];
  const messages = raw.slice(0, limit).map((m) => ({ ts: str(m, "ts") ?? "", user: str(m, "user") ?? str(m, "bot_id") ?? "", text: (str(m, "text") ?? "").slice(0, TEXT_CHARS) }));
  return { channel, name: (str(c, "name") ?? "").slice(0, 80), messages };
}
