// Summoning (the kernel's summon path, POST /summon/context|reply|react with the connection's key): an agent reads the conversation a summons came from, answers in it as the owner, and acknowledges it.
// The owner's own chats (no `entry`) are done AS THE OWNER through slack-mcp's relay (slack-live never holds the user token): reads over its GET, reply and reaction over its two fixed-shape POSTs. Ids are slack-live's event ids (`<channel>:<ts>`, map.ts) so the kernel's echo guard compares like with like; a bare ts is accepted too.
// Where the instance's bot can post (a public channel through chat:write.public, a private channel or group DM it is in), the owner's own chat is answered by that bot instead, under the agent's name and signed; where Slack turns the bot away (a DM, a conversation it is not in) the relay posts as the owner.
// A conversation that came in through a bot (`slack:bot`, or `slack:app:<id>` an agent's own app) names its `entry`: context and 👀 use that bot's token, and a reply (`reply_as: "agent"`) is posted by that bot, under the agent's name for the instance bot (`username`, chat:write.customize) and as itself for an agent's own app. No signature: the kernel adds one only for a reply as the owner.
import { BOT_ENTRY } from "./map.js";
import { toSlackMrkdwn } from "./mrkdwn.js";
import type { Api } from "./sources.js";
import type { Kv } from "@aidenhq/sdk/sqlite";

export class SummonError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
type Json = Record<string, unknown>;
type Agent = { key?: string; name?: string; emoji?: string };
const BOT_HINT = "Add the bot scopes chat:write.customize and users:read to the Slack app (Update your bot app) and reinstall it.";
/** What Slack answers when the bot cannot post in a conversation (or cannot post at all): nothing was posted, so the owner's account may answer instead. */
const BOT_TURNED_AWAY = /^(channel_not_found|not_in_channel|is_archived|missing_scope|not_allowed_token_type|invalid_auth|token_expired|token_revoked|account_inactive|restricted_action|access_denied)$/;
const EMOJI = /^:[a-z0-9_+'-]{1,50}:$/;
const botCalls = (token: string, fetchFn: typeof fetch) => {
  const call = async (method: string, body: Json) => {
    const res = await fetchFn(`https://slack.com/api/${method}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    return (await res.json().catch(() => ({ ok: false, error: `slack ${res.status}` }))) as Json;
  };
  const read: Api = async (method, params) => {
    const r = await call(method, params);
    if (r.ok !== true) throw new Error(String(r.error ?? `slack ${method}`));
    return r;
  };
  return { read, write: call };
};

export interface Relay {
  read: Api;
  write: (path: "post-message" | "add-reaction", body: Json) => Promise<Json>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const tsOf = (id: string): string => id.slice(id.lastIndexOf(":") + 1);
const TS = /^\d+\.\d+$/;

/** Slack's refusals as the kernel should read them: a missing scope or gone channel is a failure to report, never a 403 (that means "an excluded conversation": the kernel cancels the summons). */
function slackError(method: string, err: unknown, hint = "Add the User Token Scopes chat:write and reactions:write to the Slack app and Connect again."): never {
  const e = String((err as Error)?.message ?? err);
  if (/missing_scope|not_allowed_token_type/.test(e)) throw new SummonError(502, `${method}: ${e}. ${hint}`);
  throw new SummonError(502, e);
}

export function summon(o: { relay?: Relay; store: Pick<Kv, "get" | "set" | "del">; owner: () => string | undefined;
  signedIn?: () => Promise<string | null>;
  /** The bot token an entry's calls use (the instance bot's, or a running agent app's): an entry with none is refused. */
  bot?: (entry: string) => string | undefined; fetchFn?: typeof fetch }) {
  const fetchFn = o.fetchFn ?? fetch;
  const readerFor = async (entry: string | undefined): Promise<Api> => {
    if (entry) return botCalls(botOf(entry), fetchFn).read;
    await same();
    return o.relay!.read;
  };
  const botOf = (entry: string): string => {
    const token = o.bot?.(entry);
    if (!token) throw new SummonError(409, `${entry} isn't connected: its bot token isn't available`);
    return token;
  };
  // Attestation is the paired owner's, the calls are made with the sign-in's token: one account, or nothing is done.
  const same = async () => {
    if (!o.relay || !o.signedIn) throw new SummonError(503, "owner summoning needs the relay key (RELAY_KEY)");
    // ignore: a failed read reads as none
    const me = await o.signedIn().catch(() => null);
    if (!me || !o.owner() || me !== o.owner()) throw new SummonError(409, "the Slack sign-in is not the paired owner's account: Connect Slack as the account that paired the bot");
  };
  const names = new Map<string, string>();
  const author = async (m: Json, read: Api): Promise<string> => {
    const user = str(m.user);
    if (!user) return str(m.username) ?? str(m.bot_id) ?? "unknown";
    if (!names.has(user)) {
      const info = await read("users.info", { user }).then((r) => r.user as { name?: string; real_name?: string; profile?: { display_name?: string } } | undefined, () => undefined);
      names.set(user, info?.profile?.display_name || info?.real_name || info?.name || user);
    }
    return names.get(user)!;
  };
  const shape = async (channel: string, ms: Json[], read: Api) => Promise.all(ms.map(async (m) => ({
    id: `${channel}:${String(m.ts)}`, author: await author(m, read), is_owner: Boolean(o.owner()) && m.user === o.owner(), text: str(m.text) ?? "", ts: String(m.ts),
  })));

  /** The last `n` messages, oldest first, strictly before `before` when given. A thread reads its replies; a channel's top-level message is its own thread root, so when the thread has nothing before it the channel's history does. */
  async function context(b: Json) {
    const channel = str(b.resource), thread = str(b.thread), before = str(b.before) ? tsOf(str(b.before)!) : undefined;
    const n = Math.min(Math.max(Number(b.n) || 10, 1), 50);
    if (!channel) throw new SummonError(400, "resource is required");
    const read = await readerFor(str(b.entry));
    if (before && !TS.test(before)) throw new SummonError(400, "before is a message id");
    const upTo: Record<string, string> = before ? { latest: before, inclusive: "false" } : {};
    let found: Json[] = [];
    try {
      if (thread) {
        for (let cursor = "", pages = 0; pages < 10; pages++) {
          const r = await read("conversations.replies", { channel, ts: thread, limit: "200", ...upTo, ...(cursor ? { cursor } : {}) });
          // Slack repeats the thread's parent on every page: one message per ts.
          for (const m of (r.messages as Json[] | undefined) ?? []) if ((!before || Number(m.ts) < Number(before)) && !found.some((f) => f.ts === m.ts)) found.push(m);
          cursor = (r.response_metadata as { next_cursor?: string } | undefined)?.next_cursor ?? "";
          if (!cursor) break;
        }
      }
      if (found.length === 0) found = ((await read("conversations.history", { channel, limit: String(n), ...upTo })).messages as Json[] | undefined ?? []).slice().reverse();
    } catch (err) { slackError("context", err); }
    return { messages: await shape(channel, found.slice(-n), read) };
  }

  /** Posts the reply, threaded under the summons' thread in a channel and top-level in a DM; as the owner (owner chat) through the relay, as the agent (`reply_as: "agent"` with `entry`) by the entry's bot. A repeated `key` returns the first id and posts nothing. The attempt is recorded before the post; an unknown outcome (answer lost, a restart) is reconciled on retry by looking for the sender's message with that exact text since the attempt began, and only then posted again. */
  const inflight = new Map<string, Promise<{ id: string }>>();
  async function reply(b: Json) {
    const channel = str(b.resource), thread = str(b.thread), text = str(b.text), key = str(b.key), entry = str(b.entry);
    const asAgent = b.reply_as === "agent";
    if (!channel || !text || !key) throw new SummonError(400, "resource, text and key are required");
    if (asAgent && !entry) throw new SummonError(400, "a reply as the agent names its entry");
    const agent = (b.agent && typeof b.agent === "object" ? b.agent : {}) as Agent;
    // Before the lookups: nothing may await between the stored-id and in-flight checks and the post.
    if (!asAgent) await same();
    const bot = asAgent ? botCalls(botOf(entry!), fetchFn) : undefined;
    // An owner chat tries the instance bot first, when one is connected.
    const homeToken = asAgent ? undefined : o.bot?.(BOT_ENTRY);
    const home = homeToken ? botCalls(homeToken, fetchFn) : undefined;
    const done = o.store.get(`summon_reply:${key}`);
    if (done) return { id: done };
    const running = inflight.get(key);
    if (running) return running;
    const rendered = toSlackMrkdwn(text, { labelled: true });
    const persona = (entry === BOT_ENTRY && asAgent) || home ? { username: (agent.name ?? agent.key ?? "").slice(0, 80), ...(agent.emoji && EMOJI.test(agent.emoji) ? { icon_emoji: agent.emoji } : {}) } : {};
    const read: Api = bot ? bot.read : o.relay!.read;
    // The sender is verified, not guessed: the owner's user id, or the entry bot's own (auth.test), and its exact words.
    let botUser = "";
    // Who the unsure post went as: the entry's bot, the instance bot on an owner chat, or the owner.
    let sender: "bot" | "owner" = bot ? "bot" : "owner";
    const mine = (m: Json) => (sender === "bot" ? botUser !== "" && m.user === botUser : m.user === o.owner()) && m.text === rendered;
    const postBot = (b: ReturnType<typeof botCalls>): Promise<Json> => b.write("chat.postMessage", { channel, text: rendered, unfurl_links: false, unfurl_media: false, ...(thread ? { thread_ts: thread } : {}), ...persona });
    const postOwner = (): Promise<Json> => o.relay!.write("post-message", { channel, text: rendered, ...(thread ? { thread_ts: thread } : {}) });
    const p = (async () => {
      try {
        const pending = o.store.get(`summon_pending:${key}`);
        if (pending) {
          const was = JSON.parse(pending) as { at: number; as?: "bot" | "owner" }; // as: the record mark() below wrote
          const since = was.at / 1000 - 2; // our clock to Slack's: a little skew
          let seen: Json | undefined;
          if (!bot) sender = was.as === "bot" ? "bot" : "owner";
          if (sender === "bot") {
            const poster = bot ?? home;
            if (!poster) throw new Error("the bot that sent the unsure post isn't connected, so it can't be checked");
            const me = await poster.write("auth.test", {});
            if (me.ok !== true || !str(me.user_id)) throw new Error("couldn't verify the bot's identity to check the unsure post");
            botUser = String(me.user_id);
          }
          // Every page of the window, or the attempt stays pending (a throw): a scan that couldn't finish proves nothing.
          for (let cursor = "", pages = 0; !seen; pages++) {
            if (pages >= 10) throw new Error("too many messages since the unsure post to check it");
            const r = thread ? await read("conversations.replies", { channel, ts: thread, oldest: String(since), limit: "200", ...(cursor ? { cursor } : {}) })
              : await read("conversations.history", { channel, oldest: String(since), limit: "200", ...(cursor ? { cursor } : {}) });
            seen = ((r.messages as Json[] | undefined) ?? []).find((m) => mine(m) && Number(m.ts) >= since);
            cursor = (r.response_metadata as { next_cursor?: string } | undefined)?.next_cursor ?? "";
            if (!cursor) break;
          }
          if (seen) {
            const id = `${channel}:${String(seen.ts)}`;
            o.store.set(`summon_reply:${key}`, id);
            o.store.del(`summon_pending:${key}`);
            return { id };
          }
        }
        const mark = (as: "bot" | "owner") => o.store.set(`summon_pending:${key}`, JSON.stringify({ at: Date.now(), as }));
        let r: Json;
        if (home) {
          mark("bot");
          sender = "bot";
          r = await postBot(home);
          // Slack turned the bot away (nothing was posted): the owner's account answers.
          if (r.ok === false && typeof r.error === "string" && BOT_TURNED_AWAY.test(r.error)) {
            mark("owner");
            sender = "owner";
            r = await postOwner();
          }
        } else {
          mark(bot ? "bot" : "owner");
          r = await (bot ? postBot(bot) : postOwner());
        }
        if (r.ok !== true || !str(r.ts)) {
          // Slack's refusal proves nothing was posted, so nothing is pending. Any other error (internal_error, transport, unreadable answer) or a throw is uncertain: it stays pending.
          if (r.ok === false && typeof r.error === "string" && /^(channel_not_found|not_in_channel|is_archived|missing_scope|not_allowed_token_type|invalid_auth|token_expired|token_revoked|account_inactive|msg_too_long|no_text|restricted_action|access_denied)$/.test(r.error)) o.store.del(`summon_pending:${key}`);
          throw new Error(String(r.error ?? "chat.postMessage failed"));
        }
        const id = `${channel}:${String(r.ts)}`;
        o.store.set(`summon_reply:${key}`, id);
        o.store.del(`summon_pending:${key}`);
        return { id };
      } catch (err) { return slackError("reply", err, bot ? BOT_HINT : undefined); }
    })().finally(() => void inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  async function react(b: Json) {
    const channel = str(b.resource), message = str(b.message), emoji = str(b.emoji), entry = str(b.entry);
    if (!channel || !message || emoji !== "eyes" || !TS.test(tsOf(message))) throw new SummonError(400, "resource, message and emoji \"eyes\" are required");
    if (!entry) await same();
    try {
      // An entry's 👀 is only an acknowledgement: it answers 2xx whatever Slack says (the kernel files the summons on it).
      const bot = entry ? botCalls(botOf(entry), fetchFn) : undefined;
      const r = bot ? await bot.write("reactions.add", { channel, timestamp: tsOf(message), name: "eyes" }) : await o.relay!.write("add-reaction", { channel, timestamp: tsOf(message), name: "eyes" });
      if (r.ok !== true && r.error !== "already_reacted") throw new Error(String(r.error ?? "reactions.add failed"));
    } catch (err) { if (!entry) slackError("react", err); }
    return {};
  }
  return { context, reply, react };
}
export type Summon = ReturnType<typeof summon>;

export function relayWrites(base: string, key: string, fetchFn: typeof fetch = fetch, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Relay["write"] {
  return async (path, body) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchFn(`${base}/internal/${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      if (res.status === 429 && attempt === 0) {
        await sleep(Math.min(Number(res.headers.get("retry-after")) || 2, 30) * 1000);
        continue;
      }
      return (await res.json().catch(() => ({ ok: false, error: `relay ${res.status}` }))) as Json;
    }
  };
}

export const postedByAgent = (base: string, key: string, fetchFn: typeof fetch = fetch) => async (channel: string, ts: string, text: string): Promise<boolean> => {
  const res = await fetchFn(`${base}/internal/posted?${new URLSearchParams({ channel, ts, text })}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`slack-mcp posted: ${res.status}`);
  return ((await res.json()) as { posted?: boolean }).posted === true;
};

/** What slack-mcp remembers (posted.ts), less a day: an older message can't be told from an agent's, so it is never attested. */
const PROVENANCE_MS = 6 * 86_400_000;
/** An owner-authored event is the owner's own only if no agent posted it as the owner: an agent's text ("cc Aria") must never summon. An unanswerable lookup throws, so the event is retried, never attested without the answer. */
export async function attest<E extends { id: string; resource: string; text?: string; from_owner?: boolean }>(e: E, posted: (channel: string, ts: string, text: string) => Promise<boolean>, now = Date.now()): Promise<E> {
  if (!e.from_owner) return e;
  const ts = tsOf(e.id);
  if (now - Number(ts) * 1000 > PROVENANCE_MS || (await posted(e.resource, ts, e.text ?? ""))) return { ...e, from_owner: false };
  return e;
}
