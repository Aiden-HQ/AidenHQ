import { isMap } from "@aidenhq/core-sdk";
import type { HostApi, PlanResult } from "@aidenhq/core-sdk";
import { MANIFESTS } from "./app-manifests.ts";
import { argsOf, Refused, str } from "./args.ts";

// The owner's Slack apps, made or updated through Slack's App Manifest API with the pasted App Configuration Token:
// the instance's app (`basic` sign-in, `advanced` with the bot) and an agent's own app (the advanced bot without what
// only the instance's app uses). An update reads the app's manifest first and lays ours on top, so the scopes, redirect
// URLs and names the owner set stay. Every call is the owner's own write: the setup action or a module page's press.

const BOT_NAME_MAX = 21;
const APP_NAME_MAX = 35;
const APP_ID = /^A[A-Z0-9]{6,20}$/;
const AGENT_KEY = /^[a-z][a-z0-9-]{0,63}$/;
const CONFIG = "slack_config_token";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

type Manifest = Record<string, unknown>;
/** The instance's slug for an app's names: lowercased, outside `a-z0-9-` becomes `-`. */
const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");

/** The instance's names on a new app, so several AidenHQ bots in one workspace don't all want `@AidenHQ` (Slack fixes the handle at first install). */
function named(manifest: Manifest, slug: string): Manifest {
  if (!slug) return manifest;
  const appSlug = slug.slice(0, APP_NAME_MAX - "AidenHQ ()".length).replace(/-+$/, "");
  const bot = `aidenhq-${slug}`.slice(0, BOT_NAME_MAX).replace(/[-_.]+$/, "");
  return withNames(manifest, `AidenHQ (${appSlug})`, bot);
}

/** An agent's app: "<Agent> · AidenHQ", and its bot is the agent's own name. */
const agentNamed = (manifest: Manifest, name: string): Manifest => withNames(manifest, `${name} · AidenHQ`.slice(0, APP_NAME_MAX), name.slice(0, BOT_NAME_MAX));

function withNames(manifest: Manifest, app: string, bot: string): Manifest {
  const display = isMap(manifest.display_information) ? manifest.display_information : {};
  const features = isMap(manifest.features) ? manifest.features : undefined;
  const botUser = features && isMap(features.bot_user) ? features.bot_user : undefined;
  return {
    ...manifest,
    display_information: { ...display, name: app },
    ...(features ? { features: { ...features, ...(botUser ? { bot_user: { ...botUser, display_name: bot } } : {}) } } : {}),
  };
}

/** An agent's own app: the advanced manifest without the owner's user token and events and the PKCE sign-in. */
function agentManifest(): Manifest {
  const advanced: Manifest = structuredClone(MANIFESTS.advanced);
  const oauth = isMap(advanced.oauth_config) ? advanced.oauth_config : {};
  const scopes = isMap(oauth.scopes) ? oauth.scopes : {};
  const settings = isMap(advanced.settings) ? advanced.settings : {};
  const { user_events: _u, ...events } = isMap(settings.event_subscriptions) ? settings.event_subscriptions : {};
  const features = isMap(advanced.features) ? advanced.features : {};
  const bot = Array.isArray(scopes.bot) ? scopes.bot : [];
  return { ...advanced, oauth_config: { scopes: { bot } }, settings: { ...settings, event_subscriptions: events }, features };
}

/** Our manifest onto the app's own: maps merge, lists keep the app's entries and add ours (entries by value), a value ours sets wins, the app's display information stays. */
export function onto(theirs: unknown, ours: unknown, key = ""): unknown {
  if (key === "display_information" && isMap(theirs)) return theirs;
  // Where the app receives events (Socket Mode or a Request URL) is the owner's choice: an update never switches it.
  if (key === "socket_mode_enabled" && typeof theirs === "boolean") return theirs;
  if (isMap(theirs) && isMap(ours)) return Object.fromEntries([...new Set([...Object.keys(theirs), ...Object.keys(ours)])].map((k) => [k, k in ours ? (k in theirs ? onto(theirs[k], ours[k], k) : ours[k]) : theirs[k]]));
  if (Array.isArray(theirs) && Array.isArray(ours)) {
    const id = (x: unknown) => JSON.stringify(x);
    const mine = new Map(ours.map((x) => [id(x), x]));
    const kept = new Set<string>();
    const merged = theirs.map((x) => {
      const k = id(x);
      if (!mine.has(k)) return x;
      kept.add(k);
      return isMap(x) ? onto(x, mine.get(k)) : mine.get(k);
    });
    return [...merged, ...ours.filter((x) => !kept.has(id(x)))];
  }
  return ours;
}

/** The app's manifest without our retired `/aiden` command (channel binding is gone): other commands stay, and `commands` leaves the bot scopes only when none remain. */
export function retired(manifest: unknown): unknown {
  if (!isMap(manifest)) return manifest;
  const features = isMap(manifest.features) ? manifest.features : undefined;
  if (!features || !Array.isArray(features.slash_commands)) return manifest;
  const rest = features.slash_commands.filter((c) => !(isMap(c) && c.command === "/aiden"));
  if (rest.length === features.slash_commands.length) return manifest;
  const { slash_commands: _s, ...others } = features;
  const oauth = isMap(manifest.oauth_config) ? manifest.oauth_config : {};
  const scopes = isMap(oauth.scopes) ? oauth.scopes : {};
  const bot = Array.isArray(scopes.bot) && rest.length === 0 ? scopes.bot.filter((x) => x !== "commands") : scopes.bot;
  return { ...manifest, features: rest.length ? { ...others, slash_commands: rest } : others, ...(bot ? { oauth_config: { ...oauth, scopes: { ...scopes, bot } } } : {}) };
}

/** What the press asks for: the instance's app (`part`) or an agent's (`agent`), and the board's https callback for a sign-in app. */
function wanted(a: Record<string, unknown>): { manifest: Manifest; agent?: { key: string; name: string } } {
  const agent = isMap(a.agent) ? { key: str(a.agent, "key") ?? "", name: (str(a.agent, "name") ?? "").trim() } : undefined;
  if (agent) {
    if (!AGENT_KEY.test(agent.key) || !agent.name) throw new Refused("agent is { key, name }: the agent's key and the name its bot shows");
    return { manifest: agentManifest(), agent };
  }
  const part = a.part === "advanced" ? "advanced" : a.part === "basic" ? "basic" : undefined;
  if (!part) throw new Refused("part is basic (the sign-in app) or advanced (with the bot), or name an agent");
  let manifest: Manifest = structuredClone(MANIFESTS[part]);
  const board = str(a, "board_url");
  if (board) {
    if (!URL.canParse(board) || new URL(board).protocol !== "https:") throw new Refused("board_url is the board's https address");
    const oauth = isMap(manifest.oauth_config) ? manifest.oauth_config : {};
    const urls = Array.isArray(oauth.redirect_urls) ? oauth.redirect_urls : [];
    manifest = { ...manifest, oauth_config: { ...oauth, redirect_urls: [...urls, `${new URL(board).origin}/slack/callback`] } };
  }
  return { manifest };
}

/** The instance's app: Slack's answer carries its credentials, which the tool's `save` keeps for the sign-in (never an agent's app's). */
export function createApp(input: unknown): PlanResult {
  const a = argsOf(input);
  if (a.agent !== undefined) throw new Refused("create_app makes the instance's app: an agent's own is create_agent_app");
  return created(a);
}

/** An agent's own app: its tokens are pasted on the Slack page, and the instance's sign-in is never touched. */
export function createAgentApp(input: unknown): PlanResult {
  const a = argsOf(input);
  if (!isMap(a.agent)) throw new Refused("name the agent: { key, name }");
  return created(a);
}

function created(a: Record<string, unknown>): PlanResult {
  const w = wanted(a);
  const manifest = w.agent ? agentNamed(w.manifest, w.agent.name) : named(w.manifest, slugOf(str(a, "name") ?? ""));
  return { requests: [{ method: "POST", path: "/apps.manifest.create", headers: JSON_HEADERS, body: { manifest: JSON.stringify(manifest) } }] };
}

/** An app the owner already has: its manifest is read, ours laid on top. An app that has no bot yet gets the names a new one would; one with a bot keeps its handle (Slack fixed it at first install). */
export async function updateApp(input: unknown, ctx: HostApi): Promise<PlanResult> {
  const a = argsOf(input);
  const appId = str(a, "app_id") ?? "";
  if (!APP_ID.test(appId)) throw new Refused("app_id starts with A, then letters and digits (the app's Basic Information page)");
  const w = wanted(a);
  const res = await ctx.http.fetch({ url: "https://slack.com/api/apps.manifest.export", method: "POST", secret: CONFIG, headers: JSON_HEADERS, body: JSON.stringify({ app_id: appId }) });
  const answer: unknown = JSON.parse(res.body || "{}");
  if (!isMap(answer) || answer.ok !== true || !isMap(answer.manifest)) throw new Refused(`Slack didn't share that app's manifest: ${isMap(answer) && typeof answer.error === "string" ? answer.error : res.status}`);
  const current = answer.manifest;
  const hasBot = isMap(current.features) && isMap(current.features.bot_user);
  const overlay = hasBot ? withoutBotName(w.manifest) : w.agent ? agentNamed(w.manifest, w.agent.name) : named(w.manifest, slugOf(str(a, "name") ?? ""));
  return { requests: [{ method: "POST", path: "/apps.manifest.update", headers: JSON_HEADERS, body: { app_id: appId, manifest: JSON.stringify(retired(onto(current, overlay))) } }] };
}

function withoutBotName(manifest: Manifest): Manifest {
  const features = isMap(manifest.features) ? manifest.features : undefined;
  if (!features || !isMap(features.bot_user)) return manifest;
  const { display_name: _kept, ...botUser } = features.bot_user;
  return { ...manifest, features: { ...features, bot_user: botUser } };
}
