import { defineModule, Envelope, z, type HostApi } from "@aidenhq/core-sdk";
import { isObj, str, type Obj } from "./map.ts";
import { handle } from "./owner.ts";
import { decl, fetchScope, RateLimited, scopes, SlackError, start, summonCheck, webhook, type Env, type Push } from "./source.ts";

// What the Slack calls use of the host.
export type Host = { http: Pick<HostApi["http"], "fetch">; db: Pick<HostApi["db"], "query">; host: HostApi["host"] };

const API = "https://slack.com/api/";
const BOT_SECRET = "slack_live_bot_token";
const HOME_TTL_MS = 10 * 60_000;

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
async function call(ctx: Host, method: string, params: Record<string, string>, as: { secret: string } | { credential: true }): Promise<Obj> {
  const res = await ctx.http.fetch({ url: `${API}${method}?${new URLSearchParams(params)}`, method: "GET", ...as });
  if (res.status === 429) throw new RateLimited((Number(res.headers["retry-after"]) || 30) * 1000);
  const json = parse(res.body);
  if (json.ok !== true) throw new SlackError(method, str(json.error) ?? String(res.status));
  return json;
}

// Forgets the bot workspace the module remembers (a test starts without it).
export const forgetBot = (): void => {
  homeCache = undefined;
};
let homeCache: { team: string | undefined; expires: number } | undefined;
export const bot = async (ctx: Host): Promise<string | undefined> => {
  if (homeCache && homeCache.expires > Date.now()) return homeCache.team;
  let team: string | undefined;
  try {
    team = str((await call(ctx, "auth.test", {}, { secret: BOT_SECRET })).team_id);
  } catch (err) {
    // No bot installed (the host refuses the unset secret) or its token is refused: there is no live workspace, and every
    // payload is a foreign one. Any other failure is a real one.
    const unset = err instanceof Error && err.message === `secret ${BOT_SECRET} is not set`;
    if (!unset && !(err instanceof SlackError)) throw err;
  }
  homeCache = { team, expires: Date.now() + HOME_TTL_MS };
  return team;
};

const identities = new Map<string, { team: string; domain: string; user: string }>();

function envFor(ctx: Host, account: string): Env {
  return {
    api: (method, params = {}) => call(ctx, method, params, { credential: true }),
    async read(name, params) {
      const r = await ctx.host("sources.read", { name, params });
      return isObj(r) && Array.isArray(r.rows) ? r.rows.filter(isObj) : [];
    },
    async identity() {
      const known = identities.get(account);
      if (known) return known;
      const me = await call(ctx, "auth.test", {}, { credential: true });
      const domain = /^https:\/\/([a-z0-9.-]+)\.slack\.com\/?$/i.exec(str(me.url) ?? "")?.[1];
      if (!domain) throw new Error(`slack: workspace ${account} has no known address yet`);
      const team = str(me.team_id) ?? fail(`slack: workspace ${account} has no team id`);
      const id = { team, domain, user: str(me.user_id) ?? "" };
      // The webhook maps a verified team back to the account that signed in to it.
      await ctx.db.query("insert into mod_slack.teams (account, team) values ($1, $2) on conflict (account) do update set team = excluded.team", [account, team]);
      identities.set(account, id);
      return id;
    },
    home: () => bot(ctx),
    now: () => Date.now(),
  };
}

// The paired owner is the kernel's (pairing.owner on `slack`); their command DM is the one they paired in.
export const pushFor = (ctx: Host): Push => ({
  home: () => bot(ctx),
  async account(team) {
    return str((await ctx.db.query("select account from mod_slack.teams where team = $1 order by account limit 1", [team])).rows[0]?.account);
  },
  async owner() {
    const r = await ctx.host("pairing.owner", { connection: "slack" });
    const user = str(field(r, "identity"));
    if (!user) return {};
    const channel = str((await ctx.db.query("select channel from mod_slack.owner_dm where owner = $1", [user])).rows[0]?.channel);
    return { user, ...(channel ? { channel } : {}) };
  },
  async redeem(code, user, channel) {
    const r = await ctx.host("pairing.redeem", { connection: "slack", code, identity: user });
    if (field(r, "paired") !== true) {
      console.error(`slack: a pairing code from ${user} was refused (${String(field(r, "why"))})`);
      return;
    }
    await ctx.db.query("insert into mod_slack.owner_dm (owner, channel) values ($1, $2) on conflict (owner) do update set channel = excluded.channel", [user, channel]);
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

export default defineModule({
  ops: {
    // `subscriber:slack.<handler>`, the handler the `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("slack.") ? rest.slice("slack.".length) : rest, input, ctx),
    source: (rest, input, ctx) => {
      const op = rest.slice(rest.indexOf(".") + 1);
      const account = str(field(input, "account")) ?? "";
      if (op === "decl") return { decl, listen: false };
      if (op === "scopes") return scopes(envFor(ctx, account));
      if (op === "start") return start(field(input, "since") === "now" ? "now" : new Date(String(field(input, "since"))), Date.now());
      if (op === "fetch") {
        const a = FetchInput.parse(input);
        return fetchScope(envFor(ctx, account), a.scope, a.from, a.state);
      }
      if (op === "webhook") return webhook(pushFor(ctx), Envelope.parse(field(input, "envelope")));
      if (op === "summon_check") return summonCheck(envFor(ctx, account), String(field(input, "conversation")));
      throw new Error(`slack has no source op ${op}`);
    },
  },
});
