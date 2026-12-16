import { Envelope, sourceGap, z, type HostApi } from "@aidenhq/core-sdk";
import { stageFiles } from "./files.ts";
import { conversationKind, isObj, retryAfterMs, str, type Obj } from "./map.ts";
import { forgetAll, recall, remember } from "./cache.ts";
import { closedFor, hold, PaceYield, perFetch, slot } from "./pace.ts";
import { APP_ENTRY } from "./map.ts";
import { channelSizeOf, conversationOf, decl, FEED_ACTIVE_MS, feedGapScopes, fetchScope, RateLimited, scopes, SlackError, start, summonCheck, webhook, type Env, type Paired, type Push } from "./source.ts";

// What the Slack calls use of the host.
export type Host = { http: Pick<HostApi["http"], "fetch">; db: Pick<HostApi["db"], "query">; host: HostApi["host"] };

const API = "https://slack.com/api/";
const BOT_VAULT_NAME = "slack_live_bot_token";
export const APP_VAULT_NAME = "slack_live_app_token";
const HOME_TTL_MS = 10 * 60_000;
const IDENTITY_TTL_MS = 60 * 60_000;
// How long a Socket Mode holder stays the holder without a beat (its listen renews it every half minute).
export const HOLD_SECONDS = 90;
const NO_BOT = /^(invalid_auth|not_authed|account_inactive|token_revoked|token_expired|no_permission)$/;

const parse = (body: string): Obj => {
  try {
    const v: unknown = JSON.parse(body);
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
};

// The Web API as the invoke's bound account (the owner's sign-in), or with the bot's token. Slack's rate limits and
// refusals are the source's own error types; the kernel decides the backoff.
// `who` is the account of a sign-in's calls: Slack's budget is its own per method, workspace and credential (src/pace.ts).
async function call(ctx: Host, who: string, method: string, params: Record<string, string>, as: { secret: string; secret_key?: string; secret_field?: string } | { credential: true }): Promise<Obj> {
  const lane = `${who}|${"secret" in as ? `${as.secret}:${as.secret_key ?? ""}` : "user"}`;
  const { waitMs, refused, yielded } = slot(lane, method);
  if (refused) throw new RateLimited(waitMs, method);
  if (yielded) throw new PaceYield(waitMs, method);
  if (waitMs > 0) {
    await new Promise((done) => setTimeout(done, waitMs));
    // A refusal that came while this call slept closed the method to it too.
    const shut = closedFor(lane, method);
    if (shut > 0) throw new RateLimited(shut, method);
  }
  const res = await ctx.http.fetch({ url: `${API}${method}?${new URLSearchParams(params)}`, method: "GET", ...as });
  if (res.status === 429) {
    const after = retryAfterMs(res.headers);
    hold(lane, method, after);
    throw new RateLimited(after, method);
  }
  const json = parse(res.body);
  if (json.ok !== true) throw new SlackError(method, str(json.error) ?? String(res.status));
  return json;
}

const botOf = async (ctx: Host): Promise<{ team: string; user: string } | undefined> => {
  const known = recall<{ team: string; user: string }>("home");
  if (known) return known;
  let found: { team: string; user: string } | undefined;
  try {
    const me = await call(ctx, "", "auth.test", {}, { secret: BOT_VAULT_NAME });
    const team = str(me.team_id);
    if (team) found = { team, user: str(me.user_id) ?? "" };
  } catch (err) {
    // No bot installed (the host refuses the unset secret) or its token is refused: there is no live workspace, and every
    // payload is a foreign one. Any other failure is a real one.
    // Only a token Slack refuses is "no bot": an error of Slack's own (`internal_error`, a rate limit) says nothing of the
    // installation, and treating it as one would call every workspace's events foreign while it lasts.
    const unset = err instanceof Error && err.message === `secret ${BOT_VAULT_NAME} is not set`;
    if (!unset && !(err instanceof SlackError && NO_BOT.test(err.code))) throw err;
  }
  // Only a present bot is remembered: the owner may install it at any moment, and the next delivery must see it.
  if (found) remember("home", found, Date.now() + HOME_TTL_MS);
  return found;
};
export const bot = async (ctx: Host): Promise<string | undefined> => (await botOf(ctx))?.team;
// The instance bot's workspace and user, and one Web API call with its token.
export const botIdentity = botOf;
export const botCall = (ctx: Host, method: string, params: Record<string, string> = {}): Promise<Obj> => call(ctx, "", method, params, { secret: BOT_VAULT_NAME });

// The address Slack serves this sign-in's workspace under, as `auth.test` reports it: `acme.slack.com` for a workspace,
// `acme.enterprise.slack.com` for an Enterprise Grid organization, or whatever host Slack gives.
function workspaceHost(url: string | undefined): string | undefined {
  try {
    const u = new URL(url ?? "");
    return u.protocol === "https:" && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(u.hostname) ? u.hostname : undefined;
  } catch {
    return undefined;
  }
}

async function readOf(ctx: Host, name: string, params: unknown[]): Promise<Obj[]> {
  const r = await ctx.host("sources.read", { name, params });
  return isObj(r) && Array.isArray(r.rows) ? r.rows.filter(isObj) : [];
}

async function openAskOf(ctx: Host, team: string, channel: string, thread: string): Promise<boolean> {
  return field(await ctx.host("sources.open_ask_thread", { ns: team, resource: channel, thread }), "open") === true;
}

export function envFor(ctx: Host, account: string): Env {
  return {
    api: (method, params = {}) => call(ctx, account, method, params, { credential: true }),
    botApi: (method, params = {}) => call(ctx, "", method, params, { secret: BOT_VAULT_NAME }),
    async entryApi(entry, method, params = {}) {
      const agent = (await ctx.db.query("select agent from mod_slack.agent_apps where app_id = $1", [entry.slice(APP_ENTRY.length)])).rows[0]?.agent;
      if (typeof agent !== "string") throw new SlackError(method, "channel_not_found");
      return appApi(ctx, agent, method, params);
    },
    read: (name, params) => readOf(ctx, name, params),
    stage: (m, channel, ts, o) => stageFiles(ctx, { message: m, channel, ts, ...o }),
    openAsk: (team, channel, thread) => openAskOf(ctx, team, channel, thread),
    async identity(refresh = false) {
      const known = recall<{ team: string; domain: string; user: string }>(`identity:${account}`);
      if (known && !refresh) return known;
      const me = await call(ctx, account, "auth.test", {}, { credential: true });
      const host = workspaceHost(str(me.url));
      if (!host) throw new Error(`slack: workspace ${account} has no known address yet`);
      const team = str(me.team_id) ?? fail(`slack: workspace ${account} has no team id`);
      const id = { team, domain: host, user: str(me.user_id) ?? "" };
      // The webhook maps a verified team back to the account that signed in to it. Every reconcile of a connected account
      // learns it again, so the newest mapping of a team belongs to an account that is still connected.
      await ctx.db.query("insert into mod_slack.teams (account, team, user_id) values ($1, $2, $3) on conflict (account) do update set team = excluded.team, user_id = excluded.user_id, learned_at = now()", [account, team, id.user || null]);
      remember(`identity:${account}`, id, Date.now() + IDENTITY_TTL_MS);
      // The board opens this workspace's links in the Slack app, which names a workspace by its id, not its address: an
      // organization-wide install's address belongs to the organization (E-id), a workspace's to its team.
      const linkId = me.is_enterprise_install === true ? (str(me.enterprise_id) ?? team) : team;
      // ignore: best effort; the next reconcile reports again
      await ctx.host("account.identify", { hosts: { [host]: linkId } }).catch(() => undefined);
      return id;
    },
    home: () => bot(ctx),
    owner: () => pairedOwner(ctx),
    now: () => Date.now(),
  };
}

// The `sources.gap` of the live feed: the scopes `feedGapScopes` names, in the host's batches of at most a thousand.
export async function feedGap(ctx: HostApi): Promise<void> {
  const team = await bot(ctx);
  if (!team) return;
  const since = new Date(Date.now() - FEED_ACTIVE_MS).toISOString();
  const seen = (await ctx.db.query("select scope from mod_slack.feed_seen where at >= $1", [since])).rows.map((r) => String(r.scope));
  const scopes = feedGapScopes(team, await readOf(ctx, "stored", [team]), seen, Date.now());
  for (let i = 0; i < scopes.length; i += 1000) await sourceGap(ctx, { scopes: scopes.slice(i, i + 1000) });
}

// The paired owner is the kernel's (pairing.owner on `slack`); their command DM is the one they paired in. No Slack call,
// so a plan (which sends nothing itself) can read it too.
export async function ownerOf(ctx: Pick<Host, "db" | "host">): Promise<{ user?: string; channel?: string }> {
  const user = str(field(await ctx.host("pairing.owner", { connection: "slack" }), "identity"));
  if (!user) return {};
  const channel = str((await ctx.db.query("select channel from mod_slack.owner_dm where owner = $1", [user])).rows[0]?.channel);
  return { user, ...(channel ? { channel } : {}) };
}

// The owner with the bot's own user id and the agents' own apps, which routing reads, for the source.
async function pairedOwner(ctx: Host): Promise<Paired> {
  const bot = (await botOf(ctx))?.user;
  // Every proven app, connected or between connections: a refresh must not make a DM to an agent's bot a plain one in the owner's
  // own stream. (Only a connected app takes deliveries; a row goes when its agent is taken off the list.)
  const apps = (await ctx.db.query("select agent, app_id, bot_user from mod_slack.agent_apps")).rows.map((r) => ({ agent: String(r.agent), app_id: String(r.app_id), bot_user: String(r.bot_user) }));
  return { ...(await ownerOf(ctx)), ...(bot ? { bot } : {}), ...(apps.length ? { apps } : {}) };
}

// The Web API as an agent's own app (the bot token of its entry in the secret `slack_agent_apps`).
export const AGENT_APPS = "slack_agent_apps";
export const asApp = (agent: string, field: "bot_token" | "app_token" = "bot_token") => ({ secret: AGENT_APPS, secret_key: agent, secret_field: field });
export const appApi = (ctx: Host, agent: string, method: string, params: Record<string, string> = {}): Promise<Obj> => call(ctx, "", method, params, asApp(agent));

export const pushFor = (ctx: Host): Push => ({
  home: () => bot(ctx),
  async account(team) {
    // The sign-in holding the Socket Mode connection takes its own deliveries; else the newest account of the team.
    const held = str((await ctx.db.query(`select account from mod_slack.socket_holder where team = $1 and beat_at > now() - interval '${HOLD_SECONDS} seconds'`, [team])).rows[0]?.account);
    return held ?? str((await ctx.db.query("select account from mod_slack.teams where team = $1 order by learned_at desc limit 1", [team])).rows[0]?.account);
  },
  async signedIn(account) {
    return str((await ctx.db.query("select user_id from mod_slack.teams where account = $1", [account])).rows[0]?.user_id);
  },
  owner: () => pairedOwner(ctx),
  ask: (account) => {
    const env = envFor(ctx, account);
    // A delivery is bound to no sign-in, so only the bot and the agents' apps can be asked here.
    return (reader, method, params) => (reader === "user" ? Promise.reject(new SlackError(method, "no_credential")) : reader === "bot" ? env.botApi(method, params) : env.entryApi(reader, method, params));
  },
  async read(name, params) {
    return readOf(ctx, name, params);
  },
  openAsk: (team, channel, thread) => openAskOf(ctx, team, channel, thread),
  async appOf(agent) {
    const r = (await ctx.db.query("select agent, app_id, bot_user from mod_slack.agent_apps where agent = $1 and state = 'connected'", [agent])).rows[0];
    return r ? { agent: String(r.agent), app_id: String(r.app_id), bot_user: String(r.bot_user) } : undefined;
  },
  async hold(p) {
    await ctx.db.query("delete from mod_slack.pending_pairs where at < now() - interval '1 hour'");
    await ctx.db.query("insert into mod_slack.pending_pairs (key, code, owner, channel) values ($1, $2, $3, $4) on conflict do nothing", [p.key, p.code, p.user, p.channel]);
  },
  async saveResponse(trigger, url) {
    await ctx.db.query("insert into mod_slack.responses (trigger, url) values ($1, $2) on conflict do nothing", [trigger, url]);
  },
  now: () => Date.now(),
});

const fail = (why: string): never => {
  throw new Error(why);
};
const FetchInput = z.object({ scope: z.string(), from: z.object({ since: z.string(), until: z.string().optional(), page: z.string().optional() }), state: z.record(z.string(), z.unknown()).default({}) });
const field = (o: unknown, k: string): unknown => (isObj(o) ? o[k] : undefined);

// `source:slack.<op>`: the Slack source on the runner (src/source.ts).
export function sourceOp(rest: string, input: unknown, ctx: HostApi): unknown {
  const op = rest.slice(rest.indexOf(".") + 1);
  const account = str(field(input, "account")) ?? "";
  if (op === "decl") return { decl, listen: true };
  if (op === "scopes") return scopes(envFor(ctx, account));
  if (op === "start") return start(field(input, "since") === "now" ? "now" : new Date(String(field(input, "since"))), Date.now());
  if (op === "fetch") {
    const a = FetchInput.parse(input);
    return perFetch(() => fetchScope(envFor(ctx, account), a.scope, a.from, a.state));
  }
  if (op === "webhook") return webhook(pushFor(ctx), Envelope.parse(field(input, "envelope")));
  if (op === "summon_check") return summonCheck(envFor(ctx, account), String(field(input, "conversation")));
  throw new Error(`slack has no source op ${op}`);
}

// What a DM's members and a channel's size are, asked as the account's own sign-in while the listen holds it (a delivery runs bound to no sign-in, so it
// cannot): learned before the delivery is pushed, so its event names the same parties as the poll's copy.
export async function learnDm(ctx: HostApi, account: string, payload: unknown): Promise<void> {
  const ev = isObj(payload) && isObj(payload.event) ? payload.event : {};
  const channel = str(ev.channel);
  const type = str(ev.channel_type);
  if (!channel || (type !== "im" && type !== "mpim" && conversationKind(type) !== "channel")) return;
  const env = envFor(ctx, account);
  const ask = (reader: string, method: string, params: Record<string, string>) => (reader === "user" ? env.api(method, params) : reader === "bot" ? env.botApi(method, params) : env.entryApi(reader, method, params));
  const paired = await pairedOwner(ctx);
  const now = Date.now();
  await (type === "im" || type === "mpim" ? conversationOf(type, ask, paired, channel, now) : channelSizeOf(ask, paired, channel, now));
}
