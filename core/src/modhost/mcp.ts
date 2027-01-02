import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createParser } from "eventsource-parser";
import { z } from "zod";
import type { Credentials, Sent } from "./outbound.ts";
import { credentialFor, fairTimeout, healthOf, refusedAgain, renewOn401 } from "./outbound.ts";
import type { Health } from "./status.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { redactText, redactValue, secretsOf } from "./redact.ts";
import { CONNECTIONS_PAGE, hasSettingRef } from "./connection.ts";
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
// The session could not be opened, so nothing of the call was sent: `status`, the server's HTTP answer to the opening (a 401
// refused `cred`, the credential the opener sent).
class OpenFailed extends Error {
  readonly status: number | undefined;
  readonly cred: Sent | undefined;
  constructor(message: string, status: number | undefined, cred: Sent | undefined) {
    super(message);
    this.status = status;
    this.cred = cred;
  }
}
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
  // `observedAt`: when the observation this request is part of began (a check's probe), for ordering what it shows.
  request(connection: string, account: string, method: string, params: unknown, o: { write: boolean; timeoutMs?: number; signal?: AbortSignal; observedAt?: number }): Promise<McpOutcome>;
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

// One call's wire record, set by the policy fetch. `method` is the call's own request; a session's opening has none, and
// records the HTTP status its requests were answered with when one failed.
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
// A session is the target it was opened to: a revision that moves the server is a new entry, never the old session.
type Entry = { target: string; opening: Promise<Session> };
const targetOf = (t: McpTarget) => JSON.stringify([t.url, t.headers, t.own === true]);

const ok = (status: number) => status >= 200 && status <= 299;

export function createMcp(d: { target(connection: string): McpTarget | undefined; credentials: Credentials; net: NetPolicy }): Mcp {
  const sessions = new Map<string, Entry>();
  // Retired by identity: a call that ends one never takes a replacement opened since. `close` also ends calls still on it.
  const retire = (key: string, e: Entry, close: boolean) => {
    if (sessions.get(key) !== e) return;
    sessions.delete(key);
    if (close) void e.opening.then((v) => v.client.close()).catch(() => undefined);
  };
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
            } else if (w.method === undefined && !ok(status)) w.http = { status, body: "" };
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
      const startedAt = o.observedAt ?? Date.now();
      let auth: Record<string, string> = {};
      // The credential this call sends (its concrete account and value), which a 401 renews.
      let cred: Sent | undefined;
      // A tenant address still a `${settings.x}` placeholder is not an address yet: nothing is sent.
      if (!URL.canParse(target.url) || hasSettingRef(target.url) || Object.values(target.headers).some(hasSettingRef)) return { kind: "not_sent", why: `${connection} has a setting still to fill in: set it on ${CONNECTIONS_PAGE}` };
      if (target.credential) {
        // A credential goes only over https (tests' net policy may allow plain http).
        if (new URL(target.url).protocol !== "https:" && !d.net.allowHttp && !target.own) return { kind: "not_sent", why: `${connection}'s server is not https, so its credential is not sent` };
        // The lookup (a refresh, perhaps) is held to the call's deadline and end like the exchange itself.
        // The lookup can still be a refresh when the deadline ends: that is the vendor being slow, not a missing sign-in.
        let settled = false;
        const h = await bounded(credentialFor(d.credentials, { connection, account }).finally(() => (settled = true)));
        if (h === undefined && !settled) return { kind: "not_sent", why: `${connection} did not answer its credential lookup in time: the vendor may be down, so try again before reconnecting` };
        if (!h || "missing" in h) return { kind: "not_sent", why: `${connection} has no credential for account ${account}: connect it on ${CONNECTIONS_PAGE}`, unauthorized: true };
        if ("outage" in h) return { kind: "not_sent", why: h.outage };
        auth = h.headers;
        cred = h;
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
      type Unopened = { why: string; status?: number; cred?: Sent };
      // The entry this call's latest attempt used, so a 401 or a lost request retires that one only.
      let used: Entry | undefined;
      // Its connection's server moved after the call began: no server was asked, so the answer says nothing of the vendor's health.
      let moved = false;
      const session = async (): Promise<Session | Unopened> => {
        if (ended()) return { why: "the call ended before a session was opened" };
        // A call that began before its connection's server moved never touches the moved one's session.
        const now = d.target(connection);
        if (!now || targetOf(now) !== targetOf(target)) {
          moved = true;
          return { why: `${connection}'s server changed while the call started: try again` };
        }
        let e = sessions.get(key);
        if (e && e.target !== targetOf(target)) retire(key, e, true);
        e = sessions.get(key);
        if (!e) {
          const opener = cred;
          const opening = (async () => {
            const a = await attempt(undefined, (w) => open(target, w));
            if (a.value) return a.value;
            // Every caller waiting on this session reads the error: hidden of the credential the opening sent, not theirs.
            const why = redactText(errText(a.error), secretsOf(a.w.auth));
            throw new OpenFailed(why, a.w.http?.status, opener);
          })();
          const fresh: Entry = { target: targetOf(target), opening };
          e = fresh;
          sessions.set(key, fresh);
          // A failed open is let go whoever is still waiting on it, never a replacement opened since.
          opening.catch(() => {
            if (sessions.get(key) === fresh) sessions.delete(key);
          });
        }
        used = e;
        // A session other calls share is waited for only until this call's own deadline or end.
        const got = await bounded(e.opening.then((v): Session | Unopened => v, (err: unknown) => (err instanceof OpenFailed ? { why: err.message, ...(err.status === undefined ? {} : { status: err.status }), ...(err.cred ? { cred: err.cred } : {}) } : { why: errText(err) })));
        return got ?? { why: "the call ended while its session was opening" };
      };
      const drop = () => {
        if (used) retire(key, used, false);
      };
      // The session's opening as it failed for the latest attempt: its answer is the vendor's health, and a 401 to it is renewed.
      let unopened: Unopened | undefined;
      const once = async (): Promise<McpOutcome> => {
        const s = await session();
        unopened = "why" in s ? s : undefined;
        // A rate-limited opening is the vendor answering: a failure of the call, not of the connection.
        if ("why" in s && s.status === 429) return { kind: "http", status: 429, body: s.why };
        if ("why" in s) return { kind: "not_sent", why: s.why, ...(s.status === 401 ? { unauthorized: true as const } : {}) };
        if (ended()) return { kind: "not_sent", why: "the call ended before its request was sent" };
        const sessionId = s.transport.sessionId;
        const a = await attempt(method, (w) => s.client.request({ method, params: args.data }, AnyResult, { signal: w.signal, timeout: Math.max(1, deadline - Date.now()) + 1000 }));
        const { w } = a;
        // The outcome is read from the wire, never from the SDK's error.
        if (w.tooBig !== undefined) return { kind: "too_big", bytes: w.tooBig };
        if (w.http) {
          // A dead session starts a new one next time.
          if (w.http.status === 404 && sessionId !== undefined) {
            drop();
            return { kind: "session_ended" };
          }
          return { kind: "http", status: w.http.status, body: w.http.body };
        }
        if (w.reply && "error" in w.reply) return { kind: "rpc_error", code: w.reply.error.code, message: w.reply.error.message };
        if (w.reply) return { kind: "ok", result: w.reply.result };
        // A request that may have died with its session starts a new session next time.
        drop();
        const why = a.error === undefined ? "the server answered without a reply to the request" : errText(a.error);
        return w.sent ? { kind: "lost", why } : { kind: "not_sent", why };
      };
      // What the outcome says of the vendor: any answer is health, a 5xx is not, and no answer is the vendor's
      // unless the caller ended the call or its own deadline cut the connection's time short. A 401 is the credential's.
      const fair = fairTimeout(o.timeoutMs ?? target.timeoutMs, target.timeoutMs);
      const byStatus = (status: number): Health | undefined => {
        const h = healthOf(status);
        return h === "rejected" ? undefined : h;
      };
      const healthOfOutcome = (x: McpOutcome): Health | undefined => {
        if (moved) return undefined;
        if (x.kind === "http") return byStatus(x.status);
        if (x.kind !== "lost" && x.kind !== "not_sent") return "ok";
        if (unopened?.status !== undefined) return byStatus(unopened.status);
        if (o.signal?.aborted) return undefined;
        return Date.now() < deadline || fair ? "unavailable" : undefined;
      };
      // Every credential this call sent, so a vendor that echoes any of them never hands it back.
      const secrets = new Set(secretsOf(auth));
      let r = await once();
      // A read is asked again once on a new session. A write never is: it may already have acted.
      if (!o.write && (r.kind === "session_ended" || r.kind === "lost")) r = await once();
      // A 401, to the call or to the session's opening, renews the credential that was refused, for its own account. A read, or
      // a write whose session never opened (nothing of it was sent), goes again once with the replacement; a renewed
      // credential refused again is the vendor failing, never a second reconnect.
      const refused = r.kind === "http" && r.status === 401 ? cred : unopened?.status === 401 ? (unopened.cred ?? cred) : undefined;
      let health: Health | undefined;
      if (refused) {
        // The session may be bound to the refused credential: the next request opens a new one.
        drop();
        // Held to this call's own deadline and end, like everything else it waits on.
        const resend = !o.write || r.kind === "not_sent";
        const renewal = await bounded(renewOn401(d.credentials, connection, refused, startedAt, resend ? {} : { confirmed: true }));
        // Otherwise: a refusal is recorded as the sign-in's end, and a write's kept 401 (it may have acted) says nothing more.
        if (renewal && "sent" in renewal && !ended() && resend) {
          auth = renewal.sent.headers;
          cred = renewal.sent;
          for (const v of secretsOf(auth)) secrets.add(v);
          r = await once();
          const again = (r.kind === "http" && r.status === 401) || unopened?.status === 401;
          if (!again) health = healthOfOutcome(r);
          // A sign-in refused right after it was renewed is the vendor failing: a read reads it as a failure to retry.
          else if (!ended() && (await bounded(refusedAgain(d.credentials, connection, renewal, startedAt))) === false && !o.write) r = { kind: "lost", why: "the vendor refused a sign-in it had just renewed: try again later" };
        } else if (renewal && "outage" in renewal && !o.write) r = { kind: "lost", why: `the sign-in can't be renewed now: ${renewal.outage}` };
      } else health = healthOfOutcome(r);
      let out: McpOutcome;
      // A vendor that echoes the credential never hands it back, whatever it answered: redacted here, once, with the
      // headers this call sent, so a credential rotated during the call is still the one hidden.
      try {
        out = redactOutcome(r, [...secrets]);
      } catch {
        // Nested past what can be walked: the answer can't be shown safely, and a write's outcome is not known.
        out = { kind: "lost", why: "the server's reply is nested too deeply to read" };
      }
      if (health) await d.credentials.observe?.(connection, health, startedAt, out.kind === "http" ? `it answered ${out.status}` : out.kind === "lost" || out.kind === "not_sent" ? out.why.slice(0, 300) : "it answered", ...(cred ? [cred.account] : []));
      return out;
    },
    reset: (connection) => {
      for (const [k, e] of sessions) if (connection === undefined || k.startsWith(`${connection}\0`)) retire(k, e, true);
    },
  };
}
