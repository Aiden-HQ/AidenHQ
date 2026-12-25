import { readSetting, type HostApi } from "@aidenhq/core-sdk";
import { appRetired, appsConnected, appsOwed, deliveryRetired, outstanding, publish, setApps, unpublished } from "./health.ts";
import { createHash } from "node:crypto";
import { recall, remember } from "./cache.ts";
import { STAGE_DEADLINE_MS, stageEnvelope } from "./files.ts";
import { AGENT_APPS, appApi, asApp, botCall, botIdentity } from "./live.ts";
import { connectLoop, errText, NotConfigured, openAddress, RECHECK_MS, sleeper, type Link } from "./link.ts";
import { isObj, str } from "./map.ts";
import { SlackError } from "./source.ts";

// Each agent's own Slack app (the setting `slack_agent_apps`: `{ agent }` entries; the tokens are the secret of the same name, one
// entry per agent: `{ app_token, bot_token }`). People reach the agent through its app (a DM to it, a mention of it) instead of the
// instance's bot; the app's bot also reacts, replies and posts as itself. One Socket Mode connection per app, each on its own
// stream of the account's listen, so they run under the same claim as the instance's (one consumer per token across runtimes).
//
// A pair is proven before anything from it is stored: the two tokens are one app (bots.info needs the bot scope `users:read`, which
// the app's manifest adds), in the instance bot's workspace, and not an app already in use (the instance's own, or another agent's).
// The app the app-level token is for is what Slack's `hello` says, which is checked against the bot's app before any envelope.

// An agent's key as the secret map takes it (the Board's keys).
const AGENT = /^[a-z0-9][a-z0-9_-]{0,62}$/;
// The stream's name is short and plain whatever the key is.
const streamOf = (agent: string) => `app:${createHash("sha256").update(agent).digest("hex").slice(0, 16)}`;

// The agents the setting lists, in order, once each.
export async function wantedAgents(ctx: HostApi): Promise<string[]> {
  const v = await readSetting(ctx, "slack_agent_apps");
  const list = Array.isArray(v) ? v : [];
  return [...new Set(list.map((e) => (typeof e === "string" ? e : isObj(e) ? str(e.agent) : undefined)).filter((a): a is string => a !== undefined && AGENT.test(a)))];
}

type Proof = { app_id: string; team: string; bot_user: string };

// The instance's own app, from its bot (auth.test then bots.info), kept for ten minutes: an agent's app may not be it.
export async function instanceAppId(ctx: HostApi): Promise<string | undefined> {
  const known = recall<string>("instance-app");
  if (known) return known;
  const me = await botCall(ctx, "auth.test");
  const info = await botCall(ctx, "bots.info", { bot: str(me.bot_id) ?? "" }).catch((err: unknown) => (err instanceof SlackError && err.code === "missing_scope" ? undefined : Promise.reject(err)));
  const id = isObj(info?.bot) ? str(info.bot.app_id) : undefined;
  if (id) remember("instance-app", id, Date.now() + 10 * 60_000);
  return id;
}

// A key the host has no entry for is waiting for the owner, in the host's own words.
const missing = (err: unknown): never => {
  throw err instanceof Error && /^secret \S+ (is not set|has no \w+ for \S+)$/.test(err.message) ? new NotConfigured(err.message) : err;
};

/** What a bot token and an app-level token prove, short of the app Slack names at `hello`. */
async function prove(ctx: HostApi, agent: string): Promise<Proof> {
  const auth = await appApi(ctx, agent, "auth.test").catch((err: unknown) => (err instanceof SlackError ? Promise.reject(new Error(`Slack didn't accept the bot token (${err.code})`)) : missing(err)));
  const bot_user = str(auth.user_id) ?? "";
  const team = str(auth.team_id) ?? "";
  const info = await appApi(ctx, agent, "bots.info", { bot: str(auth.bot_id) ?? "" }).catch((err: unknown) => {
    if (err instanceof SlackError && err.code === "missing_scope") throw new Error("can't tell whether the two tokens are one app: update and reinstall your Slack app (Update my app on the Slack setup page adds the bot scope users:read)");
    throw new Error(`Slack didn't name the bot's app (${err instanceof Error ? err.message : String(err)})`);
  });
  const app_id = isObj(info.bot) ? str(info.bot.app_id) : undefined;
  if (!app_id) throw new Error("Slack didn't name the bot's app, so the two tokens can't be matched");
  const home = await botIdentity(ctx);
  if (!home) throw new Error("the instance's own bot isn't connected yet, so the workspace can't be checked; it is tried again shortly");
  if (team !== home.team) throw new Error("that app is installed in another Slack workspace than the instance's bot");
  if (bot_user === home.user) throw new Error("that bot is the instance's own bot");
  if (app_id === (await instanceAppId(ctx))) throw new Error("that is the instance's own Slack app: an agent needs an app of its own");
  const clash = (await ctx.db.query("select agent from mod_slack.agent_apps where agent <> $1 and (app_id = $2 or bot_user = $3)", [agent, app_id, bot_user])).rows[0]?.agent;
  if (clash !== undefined) throw new Error(`that app is already ${String(clash)}'s`);
  return { app_id, team, bot_user };
}

const problem = (ctx: HostApi, agent: string, detail: string) =>
  ctx.db.query("insert into mod_slack.agent_app_problems (agent, detail) values ($1, $2) on conflict (agent) do update set detail = excluded.detail, at = now()", [agent, detail.slice(0, 200)]);

// A short hash of the agent's whole entry (both tokens), asked of the host: a changed pair is noticed without the value being held.
const fingerprint = (ctx: HostApi, agent: string): Promise<string | null> =>
  ctx.host("secret.fingerprint", { name: AGENT_APPS, key: agent }).then((r) => (isObj(r) && typeof r.fingerprint === "string" ? r.fingerprint : null));

function appLink(ctx: HostApi, agent: string): Link {
  let proof: Proof | undefined;
  let fp: string | null = null;
  return {
    name: streamOf(agent),
    async address() {
      try {
        // The ticket first: it is the app-level token's own proof (a revoked or wrongly scoped one is refused here).
        fp = await fingerprint(ctx, agent);
        const url = await openAddress(ctx, asApp(agent, "app_token"));
        proof = await prove(ctx, agent);
        return url;
      } catch (err) {
        proof = undefined;
        // A pair that does not prove is not routed to, whatever it was before.
        await ctx.db.query("update mod_slack.agent_apps set state = 'disconnected' where agent = $1", [agent]).catch(() => undefined);
        await problem(ctx, agent, err instanceof NotConfigured ? "waiting for the app's two tokens" : errText(err));
        throw err;
      }
    },
    // Only an Events API envelope its own bot was sent is stored; anything else of the app (its own commands, if any) is acked.
    async envelope(type, payload) {
      if (type !== "events_api") return undefined;
      const body = isObj(payload)
        ? await stageEnvelope(ctx, payload, { auth: [asApp(agent, "bot_token"), { credential: true }], timeoutMs: STAGE_DEADLINE_MS })
        : payload;
      return { type: "app_events_api", payload: { agent, body } };
    },
    async hello(appId) {
      if (!proof) return false;
      if (appId !== proof.app_id) {
        await problem(ctx, agent, `the bot token and the app-level token are from different apps: the bot token is from app ${proof.app_id}, the app-level token from app ${appId ?? "?"}`);
        return false;
      }
      await ctx.db.query(
        `insert into mod_slack.agent_apps (agent, app_id, bot_user, team, state) values ($1, $2, $3, $4, 'connected')
         on conflict (agent) do update set app_id = excluded.app_id, bot_user = excluded.bot_user, team = excluded.team, state = 'connected', at = now()`,
        [agent, proof.app_id, proof.bot_user, proof.team],
      );
      await ctx.db.query("delete from mod_slack.agent_app_problems where agent = $1", [agent]);
      return true;
    },
    // Still listed, and still the bot that was proven: a rotated pair, or an agent taken off the list, ends this connection.
    async watch() {
      if (!(await wantedAgents(ctx)).includes(agent)) return "stop";
      // Either token replaced or removed ends this connection: the old app must not go on receiving.
      if ((await fingerprint(ctx, agent)) !== fp) return "restart";
      const now = await appApi(ctx, agent, "auth.test").catch((err: unknown) => (err instanceof SlackError ? { user_id: "" } : Promise.reject(err)));
      return str(now.user_id) === proof?.bot_user ? "stay" : "restart";
    },
    // Not receiving: nothing is routed to the app until a connection proves itself again.
    async ended() {
      await ctx.db.query("update mod_slack.agent_apps set state = 'disconnected' where agent = $1", [agent]);
    },
  };
}

/** How long a worked app keeps failing to prove before the fleet is told: a restart or a Slack blip is not an outage. */
const LOST_MS = 10 * 60_000;

/**
 * An agent's app that worked (it has a row) and now fails to prove, 10 minutes running: `module.health` carries its recorded
 * problem and any owner-only reconnect/reinstall action to the fleet's settler (fleet_status `degraded_modules`). In memory: a
 * restarted worker starts over and says ok once, clearing what an earlier process left (a bare ok: it proves no recovery the
 * earlier process owed).
 */
export class AppsHealth {
  private readonly since = new Map<string, number>();
  private told: string | undefined;
  async clear(ctx: HostApi): Promise<void> {
    this.since.clear();
    await this.say(ctx, [], new Map(), "");
  }

  private async say(ctx: HostApi, stuck: string[], problems: Map<string, string>, said: string): Promise<void> {
    try {
      setApps(stuck, problems);
      await publish(ctx);
      this.told = said;
    } catch (err) {
      console.error(`slack: the agent apps' health could not be reported: ${errText(err)}`);
    }
  }

  async report(ctx: HostApi, now = Date.now()): Promise<void> {
    let rows: { agent?: unknown; state?: unknown; detail?: unknown }[];
    try {
      // Any app that was proven (it has a row) and is not connected: a socket that never opens or closes before `hello` leaves no
      // problem row, and an outage without one is still an outage.
      rows = (await ctx.db.query(
        `select a.agent, a.state, p.detail
           from mod_slack.agent_apps a
           left join mod_slack.agent_app_problems p on p.agent = a.agent`,
      )).rows;
    } catch (err) {
      return console.error(`slack: the agent apps' health could not be read: ${errText(err)}`);
    }
    const lost = new Set(rows.filter((r) => r.state === "disconnected").map((r) => String(r.agent)));
    const problems = new Map(rows.flatMap((r) => (r.state === "disconnected" && typeof r.detail === "string" ? [[String(r.agent), r.detail] as const] : [])));
    // An owed app seen in the table and not disconnected has reconnected.
    appsConnected(rows.filter((r) => r.state !== "disconnected").map((r) => String(r.agent)));
    for (const agent of this.since.keys()) if (!lost.has(agent)) this.since.delete(agent);
    for (const agent of lost) if (!this.since.has(agent)) this.since.set(agent, now);
    const stuck = [...this.since].filter(([, at]) => now - at >= LOST_MS).map(([agent]) => agent).sort();
    // A bare ok (an app still owed) and the ok that follows once it is back are different things said.
    const said = stuck.length ? stuck.join(",") : appsOwed() ? "ok:owed" : "ok";
    // `ok` is said once; a degraded row is said again on every pass, since any listener ending clears the module-wide row.
    if (stuck.length || said !== this.told || unpublished() || outstanding()) await this.say(ctx, stuck, problems, said);
  }
}

/** Runs one connection per listed agent until `signal` aborts: one added to the list starts, one removed (or whose pair stops being its
 *  own app) ends, and a pair that changed reconnects. */
export async function runApps(ctx: HostApi, signal: AbortSignal): Promise<void> {
  const sleep = sleeper(signal);
  const running = new Map<string, { stop: AbortController; done: Promise<void> }>();
  const health = new AppsHealth();
  let failure: Error | undefined;
  const start = (agent: string) => {
    const stop = new AbortController();
    const end = () => stop.abort();
    signal.addEventListener("abort", end, { once: true });
    const done = connectLoop(ctx, stop.signal, appLink(ctx, agent))
      .catch((err: unknown) => void (failure ??= err instanceof Error ? err : new Error(String(err))))
      .then(async () => {
        signal.removeEventListener("abort", end);
        running.delete(agent);
        // Taken off the list: nothing of it is kept. Otherwise it is only not connected now.
        const still = await wantedAgents(ctx).then((l) => l.includes(agent), () => true);
        await (still ? ctx.db.query("update mod_slack.agent_apps set state = 'disconnected' where agent = $1", [agent]) : ctx.db.query("with a as (delete from mod_slack.agent_apps where agent = $1) delete from mod_slack.agent_app_problems where agent = $1", [agent])).catch(() => undefined);
        // A retired app can no longer commit a delivery: a failure of its stream is not outstanding any more.
        if (!still) appRetired(agent);
        if (!still) await deliveryRetired(ctx, streamOf(agent)).catch(() => undefined);
      });
    running.set(agent, { stop, done });
  };
  try {
    while (!signal.aborted) {
      if (failure) throw failure;
      let want: string[] = [];
      let listed = false;
      try {
        want = await wantedAgents(ctx);
        listed = true;
      } catch (err) {
        console.error("slack: the agent apps could not be listed", errText(err));
      }
      // Only a list that was read says who is wanted: a failed read leaves every running app alone rather than stopping them all.
      if (listed) {
        // An app that is no longer listed keeps nothing, however it stopped (its listen may have ended before the list changed).
        await ctx.db.query("with a as (delete from mod_slack.agent_apps where agent <> all($1::text[])) delete from mod_slack.agent_app_problems where agent <> all($1::text[])", [want]).catch(() => undefined);
        for (const [agent, r] of running) if (!want.includes(agent)) r.stop.abort();
        for (const agent of want) if (!running.has(agent)) start(agent);
      }
      await health.report(ctx);
      await sleep(RECHECK_MS);
    }
  } finally {
    for (const r of running.values()) r.stop.abort();
    await Promise.all([...running.values()].map((r) => r.done));
    // The listen ended by itself (Socket Mode turned off, or a shutdown): an outage told earlier is not this run's to keep, and a
    // restart reports afresh. A listen cancelled with its lease is cleared by the source lease keeper before the call ends.
    await health.clear(ctx);
  }
}
