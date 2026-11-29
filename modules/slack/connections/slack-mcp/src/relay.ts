// The sign-ins, lent narrowly to slack-live (the module's other service): the owner's Slack user token in each connected
// workspace is kept and renewed here (src/workspaces.ts), and it never leaves this service. Every route takes `?team=<team id>`
// (default: the primary workspace, where the bot lives):
//   GET /internal/workspaces     the connected workspaces: { primary, bot, workspaces: [{ team_id, name, domain, user_id }], removed }
//   POST /internal/workspaces/purged?team=  slack-live deleted that disconnected workspace's src_slack rows
//   POST /internal/primary?team= the bot's verified workspace: the primary is bound to it (when it is connected; no team: the bot
//                                was removed, so its flag is cleared and nothing holds the primary)
//   GET /internal/owner          whose sign-in it is: { user_id, team_id } (slack_owner); 409 while Slack isn't connected
//   GET /internal/slack/<method> one read the src_slack gap sync and summoning make, sent to Slack as the owner; Slack's answer as given
//   POST /internal/post-message  one message posted as the owner (chat.postMessage): {channel, text, thread_ts?}   (summoning's reply)
//   GET /internal/posted?channel=&ts=  whether this service posted that message for an agent (by ts, or by its words): { posted: boolean }
//   POST /internal/add-reaction  one reaction added as the owner (reactions.add): {channel, timestamp, name}      (summoning's 👀)
// All need slack-live's own key (slack_relay_key). Only those read methods pass, and the two writes have a fixed shape: the
// token stays here, and slack-live can't send anything else as the owner.
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Posted } from "./posted.js";

/** What the gap sync reads (slack-live src/sources.ts): nothing that writes, nothing else. */
export const RELAYED = new Set(["users.list", "users.info", "users.conversations", "conversations.history", "conversations.replies", "conversations.info"]);

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
/** The two writes' fixed bodies: the Slack call and its arguments, or why not. Nothing outside these fields reaches Slack. */
export function writeCall(path: string, b: Record<string, unknown>): { method: string; body: Record<string, unknown> } | string {
  if (path === "/internal/post-message") {
    if (!text(b.channel, 40) || !text(b.text, 40_000) || (b.thread_ts !== undefined && !text(b.thread_ts, 40))) return "channel and text are required; thread_ts is a timestamp";
    return { method: "chat.postMessage", body: { channel: b.channel, text: b.text, unfurl_links: false, unfurl_media: false, ...(b.thread_ts ? { thread_ts: b.thread_ts } : {}) } };
  }
  if (!text(b.channel, 40) || !text(b.timestamp, 40) || !text(b.name, 100)) return "channel, timestamp and name are required";
  return { method: "reactions.add", body: { channel: b.channel, timestamp: b.timestamp, name: b.name } };
}

/** One workspace's sign-in as the relay uses it. */
export interface RelayAccount {
  team_id: string;
  user_id?: string;
  /** The owner's Authorization header there; renews an access token about to expire. */
  headers: () => Promise<Record<string, string>>;
  /** Messages posted for an agent as the owner there (posted.ts): the relay's own post-message is recorded, and `GET /internal/posted` answers. */
  posted: Posted;
}

export interface RelayDeps {
  key: string | undefined;
  /** The workspace `team` names (none: the primary); undefined when it isn't connected. */
  account: (team: string | undefined) => RelayAccount | undefined;
  /** GET /internal/workspaces. */
  workspaces: () => unknown;
  /** POST /internal/workspaces/purged: false when `team` wasn't waiting to be purged. */
  purged: (team: string) => boolean;
  /** POST /internal/primary: the bot's workspace; whether it is the primary now (false: its sign-in isn't here yet). Empty: clear it. */
  primary: (team: string) => boolean;
  /** Whether any workspace's posted-message store has this message (it needs no Slack sign-in); `unknown` with no workspace known yet. */
  provenance: (channel: string, ts: string, text?: string) => boolean | "unknown";
  fetchImpl?: typeof fetch;
}

const TEAM = /^[TE][A-Z0-9]{1,20}$/;

/** Answers the relay's paths; false for every other path. */
export function relay(o: RelayDeps) {
  const doFetch = o.fetchImpl ?? fetch;
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? "/", "http://x");
    if (!url.pathname.startsWith("/internal/")) return false;
    const send = (status: number, body: unknown, extra: Record<string, string> = {}) =>
      void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra }).end(typeof body === "string" ? body : JSON.stringify(body));
    const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(o.key ?? "");
    if (!o.key || presented.length !== expected.length || !timingSafeEqual(presented, expected)) return (send(401, { error: "unauthorized" }), true);
    // `team` is this relay's own parameter: it never reaches Slack.
    const team = url.searchParams.get("team") || undefined;
    url.searchParams.delete("team");
    if (team && !TEAM.test(team)) return (send(400, { error: "team is a Slack team id" }), true);
    if (url.pathname === "/internal/workspaces") return (req.method === "GET" ? send(200, o.workspaces()) : send(405, { error: "method not allowed" }), true);
    if (url.pathname === "/internal/workspaces/purged" || url.pathname === "/internal/primary") {
      if (req.method !== "POST") return (send(405, { error: "method not allowed" }), true);
      // The primary is cleared with no team (the bot was removed); purging a workspace's rows always names it.
      if (!team && url.pathname === "/internal/workspaces/purged") return (send(400, { error: "team is required" }), true);
      if (url.pathname === "/internal/primary") return (send(200, { ok: true, bound: o.primary(team ?? "") }), true);
      o.purged(team!);
      return (send(200, { ok: true }), true);
    }
    const write = url.pathname === "/internal/post-message" || url.pathname === "/internal/add-reaction";
    const account = o.account(team);
    // The provenance lookup is this service's own record: it needs no Slack sign-in. A workspace's store not loaded yet answers
    // `unknown` (a retryable 409), never `false`: "not ours" would attest an agent's message as the owner's.
    if (req.method === "GET" && url.pathname === "/internal/posted") {
      const r = o.provenance(url.searchParams.get("channel") ?? "", url.searchParams.get("ts") ?? "", url.searchParams.get("text") ?? undefined);
      return (r === "unknown" ? send(409, { error: "the provenance record isn't loaded yet; retry" }) : send(200, { posted: r }), true);
    }
    if (req.method !== (write ? "POST" : "GET")) return (send(405, { error: "method not allowed" }), true);
    if (!account) return (send(409, { error: team ? `Slack workspace ${team} is not connected` : "Slack is not connected" }), true);
    if (write) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = (() => { try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>; } catch { return undefined; } })();
      const call = body && typeof body === "object" && !Array.isArray(body) ? writeCall(url.pathname, body) : "a JSON object is required";
      if (typeof call === "string") return (send(400, { error: call }), true);
      if (call.method === "chat.postMessage") account.posted.sending(String(call.body.channel), String(call.body.text)); // before: Slack may deliver it first
      const up = await doFetch(`https://slack.com/api/${call.method}`, { method: "POST", headers: { ...(await account.headers()), "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(call.body), signal: AbortSignal.timeout(30_000) });
      const retry = up.headers.get("retry-after");
      const answer = await up.text();
      if (call.method === "chat.postMessage") { try { const r = JSON.parse(answer) as { ok?: boolean; channel?: string; ts?: string }; if (r.ok && r.channel && r.ts) account.posted.record(r.channel, r.ts); } catch { /* not JSON: nothing to record */ } }
      return (send(up.status, answer, retry ? { "retry-after": retry } : {}), true);
    }
    if (url.pathname === "/internal/owner") return (send(200, { user_id: account.user_id ?? null, team_id: account.team_id }), true);
    const method = url.pathname.slice("/internal/slack/".length);
    if (!url.pathname.startsWith("/internal/slack/") || !RELAYED.has(method)) return (send(404, { error: "not relayed" }), true);
    const up = await doFetch(`https://slack.com/api/${method}${url.search}`, { headers: await account.headers(), signal: AbortSignal.timeout(30_000) });
    const retry = up.headers.get("retry-after");
    return (send(up.status, await up.text(), retry ? { "retry-after": retry } : {}), true);
  };
}
