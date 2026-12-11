import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createParser } from "eventsource-parser";
import { z } from "zod";
import type { Credentials } from "./host-api.ts";
import { SignInUnavailable } from "./oauth.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { redactText, redactValue, secretsOf } from "./redact.ts";
import { hasSettingRef } from "./connection.ts";
import { errText } from "../kinds/index.ts";

// The kernel's one MCP client: the SDK's `Client` over Streamable HTTP, one session per (connection, account), created
// lazily. Its fetch is the net policy with the kernel-held credential, so no module ever holds it. The SDK says only that
// a request failed; the policy fetch keeps each call's wire record (did its request reach a socket, what came back), and
// the outcome is read from that record, so a write can tell "never sent" from "sent, answer lost".

// What came of one request. `not_sent`: nothing reached the vendor. `lost`: the request may have reached it and no
// answer came, so a write's outcome is unknown.
export type McpOutcome =
  | { kind: "ok"; result: unknown }
  | { kind: "rpc_error"; code: number; message: string }
  | { kind: "http"; status: number; body: string }
  | { kind: "too_big"; bytes: number }
  // The server no longer knows the session (404 on its id) and read nothing: a write is not sent again on a new one.
  | { kind: "session_ended" }
  // `unauthorized`: nothing was sent because the connection holds no usable credential for the account (the owner must connect again).
  | { kind: "not_sent"; why: string; unauthorized?: true }
  | { kind: "lost"; why: string };
// The server refused the credential when the session opened (401 on `initialize`): nothing was sent, and only the owner's
// reconnect fixes it.
class OpenRefused extends Error {}
function redactOutcome(r: McpOutcome, secrets: readonly string[]): McpOutcome {
  switch (r.kind) {
    case "ok":
      return { kind: "ok", result: redactValue(r.result, secrets) };
    case "rpc_error":
      return { ...r, message: redactText(r.message, secrets) };
    case "http":
      return { ...r, body: redactText(r.body, secrets) };
    case "not_sent":
    case "lost":
      return { ...r, why: redactText(r.why, secrets) };
    case "too_big":
    case "session_ended":
      return r;
    default: {
      const never: never = r;
      return never;
    }
  }
}
// `own`: the address is one of the connection's own module's services (`ownServiceUrl`): plain http on its module network.
type McpTarget = { url: string; headers: Record<string, string>; credential: boolean; timeoutMs: number; own?: boolean };
export type Mcp = {
  // `write`: a lost request is never sent again; a read is retried once on a new session.
  // `timeoutMs` and `signal` bound the whole request (a caller's own deadline); the connection's timeout otherwise.
  request(connection: string, account: string, method: string, params: unknown, o: { write: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<McpOutcome>;
  // Drops every session (or one connection's), so the next request starts a new one.
  reset(connection?: string): void;
};

// A reply over this is the vendor's answer all the same; the caller says so instead of passing it on.
const MAX_REPLY = 8 * 1024 * 1024;
const Id = z.union([z.number(), z.string()]);
const Rpc = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: Id, result: z.unknown() }),
  z.object({ jsonrpc: z.literal("2.0"), id: Id.nullable(), error: z.object({ code: z.number(), message: z.string() }) }),
]);
const Params = z.record(z.string(), z.unknown()).optional();
const Sent = z.object({ method: z.string(), id: Id });
// The vendor's result is passed on as it came; callers check its shape.
const AnyResult = z.unknown();

// One call's wire record, set by the policy fetch. `method` is the call's own request; a session's opening has none.
type Wire = {
  method?: string;
  auth: Record<string, string>;
  deadline: number;
  signal: AbortSignal;
  id?: z.infer<typeof Id>;
  sent: boolean;
  reply?: z.infer<typeof Rpc>;
  http?: { status: number; body: string };
  tooBig?: number;
  // The answer ended without a reply: the call ends now, not at its deadline.
  unanswered(why: string): void;
};
type Session = { client: Client; transport: StreamableHTTPClientTransport };

const ok = (status: number) => status >= 200 && status <= 299;

export function createMcp(d: { target(connection: string): McpTarget | undefined; credentials: Credentials; net: NetPolicy }): Mcp {
  const sessions = new Map<string, Promise<Session>>();
  const wires = new AsyncLocalStorage<Wire>();

  // The SDK's fetch: every request goes through the net policy, records what it can on the call's wire record, and is
  // bounded by the call's deadline and end. The SDK's own stream (GET) is refused: the kernel takes nothing unasked.
  const policyFetch = (t: McpTarget) => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const w = wires.getStore();
    if (!w) throw new Error("an MCP request outside a call");
    if ((init?.method ?? "GET") !== "POST") return new Response(null, { status: 405 });
    if (w.signal.aborted || Date.now() >= w.deadline) throw new Error("the call ended");
    const text = typeof init?.body === "string" ? init.body : "";
    let sentMsg: z.infer<typeof Sent> | undefined;
    try {
      const m = Sent.safeParse(JSON.parse(text));
      sentMsg = m.success ? m.data : undefined;
    } catch {
      sentMsg = undefined;
    }
    const mine = w.method !== undefined && sentMsg?.method === w.method;
    if (mine && sentMsg) w.id = sentMsg.id;
    const merged = new Headers(t.headers);
    for (const [k, v] of Object.entries(w.auth)) merged.set(k, v);
    new Headers(init?.headers).forEach((v, k) => merged.set(k, v));
    const headers = Object.fromEntries(merged);
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);

    const see = (data: string) => {
      try {
        const r = Rpc.safeParse(JSON.parse(data));
        if (r.success && r.data.id === w.id) w.reply = r.data;
      } catch {
        // ignore: a non-JSON event is a keep-alive or another message, never the answer.
      }
    };
    const parser = createParser({ onEvent: (e) => see(e.data) });
    const enc = new TextEncoder();
    const ctrl = new AbortController();
    const end = () => ctrl.abort();
    w.signal.addEventListener("abort", end, { once: true });
    // Set while the SDK still reads the body; it cancels a body it doesn't need (a 202, an unknown content type), and
    // nothing more is handed to it then. The call's own request is still read to the end for its wire record.
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => void (stream = c),
      cancel: () => {
        stream = undefined;
        if (!mine) ctrl.abort();
      },
    });
    let status = 0;
    let sse = false;
    let raw = "";
    let size = 0;
    return new Promise<Response>((resolve, reject) => {
      d.net
        .request(url, {
          method: "POST",
          headers,
          body: Buffer.from(text),
          timeoutMs: Math.max(1, w.deadline - Date.now()),
          maxBytes: MAX_REPLY,
          signal: ctrl.signal,
          ...(t.own ? { own: true } : {}),
          onConnect: () => {
            if (mine) w.sent = true;
          },
          onResponse: (st, h) => {
            status = st;
            sse = (h["content-type"] ?? "").includes("text/event-stream");
            try {
              resolve(new Response([101, 204, 205, 304].includes(st) ? null : body, { status: st, headers: h }));
            } catch (err) {
              reject(err);
            }
          },
          onData: (chunk) => {
            size += Buffer.byteLength(chunk);
            if (size > MAX_REPLY) {
              if (mine) w.tooBig = size;
              ctrl.abort();
              return;
            }
            stream?.enqueue(enc.encode(chunk));
            if (!mine) return;
            if (sse && ok(status)) parser.feed(chunk);
            else raw += chunk;
          },
        })
        .then(
          () => {
            if (mine) {
              if (!ok(status)) w.http = { status, body: raw };
              else if (!sse) see(raw);
              if (ok(status) && !w.reply) w.unanswered("the server answered without a reply to the request");
            }
            stream?.close();
            stream = undefined;
          },
          (err: unknown) => {
            if (status === 0) return reject(err instanceof Error ? err : new Error(String(err)));
            stream?.error(err);
            stream = undefined;
            if (mine && !w.reply) w.unanswered(w.tooBig ? "the reply is too large" : errText(err));
          },
        )
        .finally(() => w.signal.removeEventListener("abort", end));
    });
  };

  // initialize, then initialized: a failure here sent no request of the caller's.
  async function open(t: McpTarget, w: Wire): Promise<Session> {
    const transport = new StreamableHTTPClientTransport(new URL(t.url), {
      fetch: policyFetch(t),
      // Redirects go back to the policy fetch, which never follows one: a request is never sent twice.
      redirectPolicy: "follow",
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client({ name: "aidenhq", version: "1" });
    try {
      await wires.run(w, () => client.connect(transport, { timeout: Math.max(1, w.deadline - Date.now()), signal: w.signal }));
    } catch (err) {
      await client.close().catch(() => undefined);
      throw new Error(`the session could not be opened: ${w.http ? `the server answered ${w.http.status}` : errText(err)}`);
    }
    return { client, transport };
  }

  return {
    async request(connection, account, method, params, o) {
      const target = d.target(connection);
      if (!target) return { kind: "not_sent", why: `${connection} is not an MCP connection of a loaded module` };
      const args = Params.safeParse(params);
      if (!args.success) return { kind: "not_sent", why: "an MCP request's params must be an object" };
      // One deadline for the whole call: opening a session, the request and a read's one retry share it.
      const deadline = Date.now() + Math.max(1, o.timeoutMs ?? target.timeoutMs);
      const ended = () => o.signal?.aborted === true || Date.now() >= deadline;
      // Waits for `p` only until this call's deadline or end; undefined when the call ends first.
      const bounded = async <T>(p: Promise<T>): Promise<T | undefined> => {
        if (ended()) return undefined;
        let stop: () => void = () => undefined;
        const over = new Promise<undefined>((resolve) => (stop = () => resolve(undefined)));
        const timer = setTimeout(stop, Math.max(1, deadline - Date.now()));
        o.signal?.addEventListener("abort", stop, { once: true });
        try {
          return await Promise.race([p, over]);
        } finally {
          clearTimeout(timer);
          o.signal?.removeEventListener("abort", stop);
        }
      };
      let auth: Record<string, string> = {};
      // A tenant address still a `${settings.x}` placeholder is not an address yet: nothing is sent.
      if (!URL.canParse(target.url) || hasSettingRef(target.url) || Object.values(target.headers).some(hasSettingRef)) return { kind: "not_sent", why: `${connection} has a setting still to fill in: set it in Settings → Connections` };
      if (target.credential) {
        // A credential goes only over https (tests' net policy may allow plain http).
        if (new URL(target.url).protocol !== "https:" && !d.net.allowHttp && !target.own) return { kind: "not_sent", why: `${connection}'s server is not https, so its credential is not sent` };
        // The lookup (a refresh, perhaps) is held to the call's deadline and end like the exchange itself.
        // The lookup can still be a refresh when the deadline ends: that is the vendor being slow, not a missing sign-in.
        let settled = false;
        const lookup = d.credentials.headers({ connection, account }).catch((err: unknown) => {
          if (!(err instanceof SignInUnavailable)) console.error(`modhost: the credential of ${connection} could not be had`, err);
          return err instanceof SignInUnavailable ? err : undefined;
        }).finally(() => (settled = true));
        const h = await bounded(lookup);
        // An outage is the vendor's, not a missing sign-in: say so instead of sending the owner to reconnect.
        if (h instanceof SignInUnavailable) return { kind: "not_sent", why: h.message };
        if (h === undefined && !settled) return { kind: "not_sent", why: `${connection} did not answer its credential lookup in time: the vendor may be down, so try again before reconnecting` };
        if (!h) return { kind: "not_sent", why: `${connection} has no credential for account ${account}: connect it in Settings → Connections`, unauthorized: true };
        auth = h;
      }
      const key = `${connection}\0${account}`;
      // A fresh wire record per attempt, ended by the call's deadline or end, or by its answer ending without a reply.
      const attempt = async <T>(withMethod: string | undefined, run: (w: Wire) => Promise<T>): Promise<{ w: Wire; value?: T; error?: unknown }> => {
        const ctrl = new AbortController();
        let unanswered: (why: string) => void = () => undefined;
        const cut = new Promise<never>((_, reject) => (unanswered = (why) => reject(new Error(why))));
        cut.catch(() => undefined);
        const w: Wire = { ...(withMethod ? { method: withMethod } : {}), auth, deadline, signal: ctrl.signal, sent: false, unanswered };
        const stop = () => {
          ctrl.abort();
          unanswered("the call ended");
        };
        const timer = setTimeout(stop, Math.max(1, deadline - Date.now()));
        o.signal?.addEventListener("abort", stop, { once: true });
        try {
          return { w, value: await Promise.race([wires.run(w, () => run(w)), cut]) };
        } catch (error) {
          return { w, error };
        } finally {
          clearTimeout(timer);
          o.signal?.removeEventListener("abort", stop);
          // Ends whatever the SDK still waits on for this attempt.
          ctrl.abort();
        }
      };
      const session = async (): Promise<Session | { why: string; unauthorized?: true }> => {
        if (ended()) return { why: "the call ended before a session was opened" };
        let s = sessions.get(key);
        if (!s) {
          const opening = (async () => {
            const a = await attempt(undefined, (w) => open(target, w));
            if (a.value) return a.value;
            // Every caller waiting on this session reads the error: hidden of the credential the opening sent, not theirs.
            const why = redactText(errText(a.error), secretsOf(a.w.auth));
            throw a.w.http?.status === 401 ? new OpenRefused(why) : new Error(why);
          })();
          s = opening;
          sessions.set(key, opening);
          // A failed open is let go whoever is still waiting on it, never a replacement opened since.
          opening.catch(() => {
            if (sessions.get(key) === opening) sessions.delete(key);
          });
        }
        // A session other calls share is waited for only until this call's own deadline or end.
        const got = await bounded(s.then((v): Session | { why: string; unauthorized?: true } => v, (err: unknown) => ({ why: errText(err), ...(err instanceof OpenRefused ? { unauthorized: true as const } : {}) })));
        return got ?? { why: "the call ended while its session was opening" };
      };
      const drop = (s: Session) => {
        void sessions.get(key)?.then((cur) => {
          if (cur === s) sessions.delete(key);
        });
      };
      const once = async (): Promise<McpOutcome> => {
        const s = await session();
        if ("why" in s) return { kind: "not_sent", why: s.why, ...(s.unauthorized ? { unauthorized: true as const } : {}) };
        if (ended()) return { kind: "not_sent", why: "the call ended before its request was sent" };
        const sessionId = s.transport.sessionId;
        const a = await attempt(method, (w) => s.client.request({ method, params: args.data }, AnyResult, { signal: w.signal, timeout: Math.max(1, deadline - Date.now()) + 1000 }));
        const { w } = a;
        // The outcome is read from the wire, never from the SDK's error.
        if (w.tooBig !== undefined) return { kind: "too_big", bytes: w.tooBig };
        if (w.http) {
          // A dead session starts a new one next time.
          if (w.http.status === 404 && sessionId !== undefined) {
            drop(s);
            return { kind: "session_ended" };
          }
          return { kind: "http", status: w.http.status, body: w.http.body };
        }
        if (w.reply && "error" in w.reply) return { kind: "rpc_error", code: w.reply.error.code, message: w.reply.error.message };
        if (w.reply) return { kind: "ok", result: w.reply.result };
        // A request that may have died with its session starts a new session next time.
        drop(s);
        const why = a.error === undefined ? "the server answered without a reply to the request" : errText(a.error);
        return w.sent ? { kind: "lost", why } : { kind: "not_sent", why };
      };
      let r = await once();
      // A read is asked again once on a new session. A write never is: it may already have acted.
      if (!o.write && (r.kind === "session_ended" || r.kind === "lost")) r = await once();
      // A vendor that echoes the credential never hands it back, whatever it answered: redacted here, once, with the
      // headers this call sent, so a credential rotated during the call is still the one hidden.
      try {
        return redactOutcome(r, secretsOf(auth));
      } catch {
        // Nested past what can be walked: the answer can't be shown safely, and a write's outcome is not known.
        return { kind: "lost", why: "the server's reply is nested too deeply to read" };
      }
    },
    reset: (connection) => {
      for (const [k, s] of sessions) {
        if (connection !== undefined && !k.startsWith(`${connection}\0`)) continue;
        void s.then((v) => v.client.close()).catch(() => undefined);
        sessions.delete(k);
      }
    },
  };
}
