import { readSetting, type HostApi } from "@aidenhq/core-sdk";
import { instanceAppId, runApps } from "./agents.ts";
import { connectLoop, errText, IDLE_MS, NotConfigured, openAddress, RECHECK_MS, sleeper, type Link } from "./link.ts";
import { bot, envFor, HOLD_SECONDS, ownerOf } from "./live.ts";
import { isObj, objs, str } from "./map.ts";
import { noteEvent, noteSocket } from "./pair.ts";
import { SlackError } from "./source.ts";

// Slack's Socket Mode as the source's `listen`: the kernel holds one lease per signed-in account, runs this under it, and
// answers each `sources.push` only after the delivery committed (src/link.ts keeps each connection up). The frames are the Events
// API's, slash commands' and interactive payloads' own bodies, so `webhook` (src/source.ts) maps them exactly as the signed HTTP
// route's: its ids (`channel:ts`, `command:<trigger>`, `action:<trigger>`) make a redelivered envelope one event.
//
// Only one consumer per app-level token: a second one splits Slack's events between the two. The account whose listen holds the
// claim below runs every connection: the instance bot's and each agent's own app (src/agents.ts), one stream each; every other
// account's listen waits.

const APP_VAULT_NAME = "slack_live_app_token";

export const CLAIM = `insert into mod_slack.socket_holder (team, account, beat_at)
  select $1, $2, now() where exists (select 1 from mod_slack.teams where team = $1 and account = $2)
  on conflict (team) do update set account = excluded.account, beat_at = now()
  where mod_slack.socket_holder.account = excluded.account or mod_slack.socket_holder.beat_at < now() - interval '${HOLD_SECONDS} seconds'`;

// Whether this account's listen holds the sockets now (and keeps it so): socket mode is chosen, the bot is installed and
// this account is signed in to the bot's workspace and no other sign-in of it has a live claim. Claiming and renewing are one statement, so two listens (in
// any runtime) never both hold it; a holder that stopped is replaced once its beat is old.
async function mine(ctx: HostApi, account: string): Promise<boolean> {
  if ((await readSetting(ctx, "slack_events")) !== "socket") return false;
  const home = await bot(ctx);
  if (home === undefined) return false;
  return (await ctx.db.query(CLAIM, [home, account])).rowCount === 1;
}

// A DM the owner has with another person or bot, whom it is with, learned once while an agent has an app of its own: a DM with an
// agent's bot is that agent's whichever stream sees it first, so the owner's own events must know whose DM it is. A refusal that
// will repeat leaves the DM a plain one; anything else throws, so the event is sent again and never classified without it.
const NO_PEER = /^(channel_not_found|access_denied)$/;
// A refusal of the sign-in itself (no scope, a revoked token) says nothing of the DM: it is not remembered, and the event goes on
// unclassified until the sign-in is repaired.
const SIGNIN_REFUSED = /^(missing_scope|not_allowed_token_type|invalid_auth|token_revoked)$/;
async function learnPeer(ctx: HostApi, account: string, payload: unknown): Promise<void> {
  const body = isObj(payload) ? payload : {};
  const ev = isObj(body.event) ? body.event : {};
  const channel = str(ev.channel);
  if (!channel || ev.type !== "message" || ev.channel_type !== "im" || objs(body.authorizations).some((a) => a.is_bot === true)) return;
  if ((await ctx.db.query("select 1 from mod_slack.agent_apps where state = 'connected' limit 1")).rowCount === 0) return;
  if ((await ownerOf(ctx)).channel === channel) return;
  if ((await ctx.db.query("select 1 from mod_slack.dm_peers where channel = $1", [channel])).rowCount) return;
  let peer = "";
  try {
    const info = (await envFor(ctx, account).api("conversations.info", { channel })).channel;
    peer = str(isObj(info) ? info.user : undefined) ?? "";
  } catch (err) {
    if (err instanceof SlackError && SIGNIN_REFUSED.test(err.code)) return;
    if (!(err instanceof SlackError && NO_PEER.test(err.code))) throw err;
  }
  await ctx.db.query("insert into mod_slack.dm_peers (channel, peer) values ($1, $2) on conflict do nothing", [channel, peer]);
}

const instanceLink = (ctx: HostApi, account: string): Link => ({
  name: "instance",
  address: () => openAddress(ctx, { secret: APP_VAULT_NAME }),
  async envelope(type, payload) {
    if (type === "events_api") await learnPeer(ctx, account, payload);
    await noteEvent(ctx, payload).catch(() => undefined);
    return { type, payload };
  },
  // The app-level token must be the instance's own app's: an agent's app token pasted here would take that agent's private DMs as
  // the instance bot's. Where the instance's app can't be known (its bot lacks users:read), the socket stays, as it did.
  async hello(appId) {
    const own = await instanceAppId(ctx).catch(() => undefined);
    // Where the instance's app can't be known, an app that is some agent's own is still never the instance's.
    const agents = appId === undefined ? 0 : (await ctx.db.query("select 1 from mod_slack.agent_apps where app_id = $1", [appId])).rowCount;
    if ((own !== undefined && appId !== undefined && appId !== own) || agents) {
      console.error("slack: the app-level token pasted for the instance's bot is another app's: it is not used");
      await noteSocket(ctx, false, "The app-level token is from another Slack app than the bot token: paste the app-level token of the bot's own app").catch(() => undefined);
      return false;
    }
    await noteSocket(ctx, true).catch(() => undefined);
    return true;
  },
  async ended() {
    await noteSocket(ctx, false).catch(() => undefined);
  },
  // The bot token alone looks complete: say what is missing.
  async waiting(_err: NotConfigured) {
    await ctx.notify("Slack's live events are waiting for the app-level token: in your Slack app's Basic Information, App-Level Tokens, add one with the scope connections:write and paste it in the Slack bot setup.", { key: "slack-app-token-missing", kind: "info" });
  },
});

export async function listen(at: { account: string; position: string | null }, ctx: HostApi): Promise<void> {
  const signal = ctx.call.signal;
  const sleep = sleeper(signal);
  try {
    while (!signal.aborted) {
      // Asked again before every round: the setting, the bot and the account's mapping may all change while it waits.
      const holding = await mine(ctx, at.account).catch((err: unknown) => (console.error(`slack: socket mode of account ${at.account} could not check its claim`, errText(err)), false));
      if (!holding) {
        await sleep(IDLE_MS);
        continue;
      }
      // This listen proves each app afresh: what an earlier one (perhaps a worker that died) left as connected is not.
      await ctx.db.query("update mod_slack.agent_apps set state = 'disconnected'").catch(() => undefined);
      // Everything under one signal: losing the claim (another sign-in took the workspace's sockets) ends all of it.
      const hold = new AbortController();
      const stop = () => hold.abort();
      signal.addEventListener("abort", stop, { once: true });
      const renew = setInterval(() => {
        void mine(ctx, at.account).then(
          (still) => void (still || hold.abort()),
          // A lookup that failed says nothing: the sockets stay.
          () => undefined,
        );
      }, RECHECK_MS);
      try {
        await Promise.all([connectLoop(ctx, hold.signal, instanceLink(ctx, at.account)), runApps(ctx, hold.signal)]);
      } finally {
        clearInterval(renew);
        signal.removeEventListener("abort", stop);
        hold.abort();
      }
    }
  } finally {
    // Gives the claim back at once where it can; a call that already ended leaves it to age out.
    await ctx.db.query("delete from mod_slack.socket_holder where account = $1", [at.account]).catch(() => undefined);
  }
}
