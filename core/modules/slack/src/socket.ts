import { readSetting, type HostApi } from "@aidenhq/core-sdk";
import { instanceAppId, runApps } from "./agents.ts";
import { STAGE_DEADLINE_MS, stageEnvelope } from "./files.ts";
import { deliveryRetired } from "./health.ts";
import { connectLoop, errText, IDLE_MS, NotConfigured, openAddress, RECHECK_MS, sleeper, type Link } from "./link.ts";
import { APP_VAULT_NAME, bot, HOLD_SECONDS, learnDm, ownerOf } from "./live.ts";
import { isObj, objs, str } from "./map.ts";
import { noteEvent, noteSocket } from "./pair.ts";
import { SlackError } from "./source.ts";

// Slack's Socket Mode as the source's `listen`: the kernel holds one lease per signed-in account, runs this under it, and
// answers each `sources.push` only after the delivery committed (src/link.ts keeps each connection up). The frames are the Events
// API's and interactive payloads' own bodies, so `webhook` (src/source.ts) maps them exactly as the signed HTTP
// route's: its ids (`channel:ts`, `action:<trigger>`) make a redelivered envelope one event.
//
// Only one consumer per app-level token: a second one splits Slack's events between the two. The account whose listen holds the
// claim below runs every connection: the instance bot's and each agent's own app (src/agents.ts), one stream each; every other
// account's listen waits.

export const CLAIM = `insert into mod_slack.socket_holder (team, account, beat_at)
  select $1, $2, now() where exists (select 1 from mod_slack.teams where team = $1 and account = $2)
  on conflict (team) do update set account = excluded.account, beat_at = now()
  where mod_slack.socket_holder.account = excluded.account or mod_slack.socket_holder.beat_at < now() - interval '${HOLD_SECONDS} seconds'
  returning beat_at::text as beat`;

// A beat is renewed only from the beat this listen wrote: a later claim of the same account (a restarted listen) or of another one
// changes the row's beat, so a stale listen's renewal and release both find nothing and cannot touch the replacement's claim.
export const RENEW = `update mod_slack.socket_holder set beat_at = now() where team = $1 and account = $2 and beat_at::text = $3
  and exists (select 1 from mod_slack.teams where team = $1 and account = $2) returning beat_at::text as beat`;
const RELEASE = "delete from mod_slack.socket_holder where team = $1 and account = $2 and beat_at::text = $3";
// How often the claim is renewed, and how long after the last good renewal the sockets are given up: the hold's own age-out less a beat.
const BEAT_MS = 20_000;
const EXPIRY_MS = HOLD_SECONDS * 1000 - BEAT_MS;

// Whether this account's listen may hold the sockets: socket mode is chosen and the bot is installed (the claim itself is `claim`).
async function wanted(ctx: HostApi): Promise<string | undefined> {
  if ((await readSetting(ctx, "slack_events")) !== "socket") return undefined;
  return bot(ctx);
}

// Claims the workspace's sockets for this account: its beat, or nothing while another sign-in's beat is live.
async function claim(ctx: HostApi, account: string): Promise<{ team: string; beat: string } | undefined> {
  const team = await wanted(ctx);
  if (team === undefined) return undefined;
  const beat = (await ctx.db.query(CLAIM, [team, account])).rows[0]?.beat;
  return typeof beat === "string" ? { team, beat } : undefined;
}

const instanceLink = (ctx: HostApi, account: string): Link => ({
  name: "instance",
  address: () => openAddress(ctx, { secret: APP_VAULT_NAME }),
  async envelope(type, payload) {
    // A failure to learn a DM's members leaves the delivery to be stored without them (the poll's copy of it names them later).
    if (type === "events_api") await learnDm(ctx, account, payload).catch((err: unknown) => console.error("slack: a DM's members could not be learned", errText(err)));
    await noteEvent(ctx, payload).catch(() => undefined);
    // Its files are fetched and staged here, bound to the sign-in, before the delivery is pushed.
    const body = type === "events_api" && isObj(payload) ? await stageEnvelope(ctx, payload, { timeoutMs: STAGE_DEADLINE_MS }) : payload;
    return { type, payload: body };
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
  let held: { team: string; beat: string } | undefined;
  try {
    while (!signal.aborted) {
      // Asked again before every round: the setting, the bot and the account's mapping may all change while it waits.
      held = await claim(ctx, at.account).catch((err: unknown) => (console.error(`slack: socket mode of account ${at.account} could not check its claim`, errText(err)), undefined));
      if (!held) {
        // Sockets no longer wanted (HTTP delivery, no bot): the instance link can deliver nothing, so no failure of it is outstanding.
        // Merely not holding the claim says nothing: another account's listen runs the link.
        if ((await wanted(ctx).catch(() => "unknown")) === undefined) await deliveryRetired(ctx, "instance").catch(() => undefined);
        await sleep(IDLE_MS);
        continue;
      }
      // This listen proves each app afresh: what an earlier one (perhaps a worker that died) left as connected is not.
      await ctx.db.query("update mod_slack.agent_apps set state = 'disconnected'").catch(() => undefined);
      // Everything under one signal: losing the claim (another sign-in took the workspace's sockets) ends all of it.
      const hold = new AbortController();
      const stop = () => hold.abort();
      signal.addEventListener("abort", stop, { once: true });
      let lastGood = Date.now();
      const me = held;
      // The claim's own heartbeat: independent of every other lookup. No row renewed means the claim is lost; a failing database is
      // given until the hold would age out, and then the sockets go (another sign-in may take them over).
      const beat = setInterval(() => {
        void ctx.db.query(RENEW, [me.team, at.account, me.beat]).then(
          (r) => {
            const next = r.rows[0]?.beat;
            if (typeof next !== "string") return hold.abort();
            me.beat = next;
            lastGood = Date.now();
          },
          (err: unknown) => console.error(`slack: the socket claim of account ${at.account} could not be renewed`, errText(err)),
        );
      }, BEAT_MS);
      const expiry = setInterval(() => void (Date.now() - lastGood >= EXPIRY_MS && hold.abort()), 5_000);
      // Whether the sockets are still wanted (the setting, the bot) is its own check; a lookup that failed says nothing.
      const recheck = setInterval(() => void wanted(ctx).then((team) => void (team === me.team || hold.abort()), () => undefined), RECHECK_MS);
      try {
        await Promise.all([connectLoop(ctx, hold.signal, instanceLink(ctx, at.account)), runApps(ctx, hold.signal)]);
      } finally {
        clearInterval(beat);
        clearInterval(expiry);
        clearInterval(recheck);
        signal.removeEventListener("abort", stop);
        hold.abort();
        // Gives the claim back at once where it can (only the one this hold wrote); one that is lost or unreachable ages out.
        await ctx.db.query(RELEASE, [me.team, at.account, me.beat]).catch(() => undefined);
        held = undefined;
      }
    }
  } finally {
    if (held) await ctx.db.query(RELEASE, [held.team, at.account, held.beat]).catch(() => undefined);
  }
}
