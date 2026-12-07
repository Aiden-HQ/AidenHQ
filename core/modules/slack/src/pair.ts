import { readSetting, z, type HostApi } from "@aidenhq/core-sdk";
import { instanceAppId } from "./agents.ts";
import { botCall, botIdentity, HOLD_SECONDS } from "./live.ts";
import { isObj, str } from "./map.ts";

// What the setup page shows while the owner pairs with the bot: the link that opens the bot's DM, and, once a code has gone a minute
// unused, what this module can see of why (the kernel asks `pair_stalled`; the page adds what only the owner can check). Times and
// states only: never a message or a code.

/** A delivery reached the bot over Socket Mode (what it was, not what it said). */
export async function noteEvent(ctx: { db: Pick<HostApi["db"], "query"> }, payload: unknown): Promise<void> {
  const ev = isObj(payload) && isObj(payload.event) ? payload.event : {};
  const dm = ev.type === "message" && ev.channel_type === "im";
  await ctx.db.query("update pair_watch set event_at = now(), dm_at = case when $1 then now() else dm_at end", [dm]);
}

/** A DM carrying a pairing code came in, and it did not pair. */
export const noteRefused = (ctx: { db: Pick<HostApi["db"], "query"> }): Promise<unknown> => ctx.db.query("update pair_watch set refused_at = now()");

/** The instance bot's socket is up and proven the bot's own, or it is not (a refusal keeps its `problem`, e.g. the wrong app-level token, until a proven one). */
export const noteSocket = (ctx: { db: Pick<HostApi["db"], "query"> }, up: boolean, problem?: string): Promise<unknown> =>
  up || problem !== undefined ? ctx.db.query("update pair_watch set socket_up = $1, socket_problem = $2", [up, problem ?? null]) : ctx.db.query("update pair_watch set socket_up = false");

/** Opens the bot's DM tab in the owner's Slack; the owner sends the code there, so the link carries none. */
export async function pairLink(_input: unknown, ctx: HostApi): Promise<{ link: string; label: string }> {
  const [bot, app] = await Promise.all([botIdentity(ctx), instanceAppId(ctx)]);
  if (!bot || !app) throw new Error("the bot's app isn't known yet (the bot token isn't saved, or the bot lacks the users:read scope)");
  const handle = str(await botCall(ctx, "auth.test").then((me) => me.user)) ?? "";
  return { link: `https://slack.com/app_redirect?${new URLSearchParams({ app, team: bot.team, tab: "messages" })}`, label: handle ? `Open the DM with @${handle}` : "Open the bot's DM" };
}

const Since = z.object({ since: z.string().refine((s) => !Number.isNaN(Date.parse(s))) });
// A listen that holds the workspace's sockets renews its claim every half minute; a flag whose holder went quiet is stale.
const HELD = `exists (select 1 from socket_holder h where h.beat_at > now() - interval '${HOLD_SECONDS} seconds')`;

/** What can be seen of why a code sent to the bot has not paired: the bot token, what the socket needs, and what has reached the bot since the code was shown. */
export async function pairStalled(input: unknown, ctx: HostApi): Promise<{ observed: string[] }> {
  // Over the Events API the app's own webhook delivers; there is no socket to describe.
  if ((await readSetting(ctx, "slack_events")) !== "socket") return { observed: [] };
  const { since } = Since.parse(input);
  const bad = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const me = await botCall(ctx, "auth.test").then(
    (m) => m,
    (err: unknown) => bad(err),
  );
  const token = typeof me === "string" ? `Slack doesn't accept the bot token (${me})` : `Slack accepts the bot token (@${str(me.user) ?? "the bot"}, workspace ${str(me.team_id) ?? "?"})`;
  // Socket Mode needs the app-level token, and a signed-in account of the bot's workspace to take the events through.
  const noAppToken = await ctx.http.fetch({ url: "https://slack.com/api/auth.test", secret: "slack_live_app_token" }).then(() => false, (err: unknown) => err instanceof Error && /is not set$/.test(err.message));
  const team = typeof me === "string" ? undefined : str(me.team_id);
  // Every reconcile of a signed-in account learns its team again (at least every 15 minutes), so a mapping not renewed for an hour has no account behind it.
  const signedIn = team === undefined || (await ctx.db.query("select 1 from teams where team = $1 and learned_at > now() - interval '1 hour'", [team])).rowCount > 0;
  const w = (await ctx.db.query(`select event_at > $1 as event, dm_at > $1 as dm, refused_at > $1 as refused, socket_up and ${HELD} as up, socket_problem from pair_watch`, [since])).rows[0] ?? {};
  const events = w.refused === true
    ? "The bot got a code that didn't work: make a new code and paste it alone, exactly as shown"
    : w.event !== true
      ? "No Slack event has reached the bot since the code was shown"
      : w.dm === true
        ? "A DM reached the bot since the code was shown"
        : "Slack events reached the bot since the code was shown, but none was a DM";
  return {
    observed: [
      token,
      ...(noAppToken ? ["The app-level token isn't saved yet: the bot's setup asks for it before the code can arrive"] : []),
      ...(signedIn ? [] : ["Slack (your account) isn't connected to the bot's workspace: the bot takes its events through that sign-in"]),
      ...(typeof w.socket_problem === "string" ? [w.socket_problem] : []),
      w.up === true ? "The socket to Slack is connected" : "The socket to Slack is not connected",
      events,
    ],
  };
}
