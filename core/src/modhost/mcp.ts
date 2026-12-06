import { z } from "zod";
import type { Credentials } from "./host-api.ts";
import type { NetPolicy } from "./netpolicy.ts";

// The kernel's one MCP client: Streamable HTTP, one session per (connection, account), created lazily. Every request
// goes through the net policy with the kernel-held credential, so no module ever holds it.

// What came of one request. `not_sent`: nothing reached the vendor. `lost`: the request may have reached it and no
// answer came, so a write's outcome is unknown.
export type McpOutcome =
  | { kind: "ok"; result: unknown }
  | { kind: "rpc_error"; code: number; message: string }
  | { kind: "http"; status: number; body: string }
  | { kind: "too_big"; bytes: number }
  // The server no longer knows the session (404 on its id) and read nothing: a write is not sent again on a new one.
  | { kind: "session_ended" }
  | { kind: "not_sent"; why: string }
  | { kind: "lost"; why: string };
type McpTarget = { url: string; headers: Record<string, string>; credential: boolean; timeoutMs: number };
export type Mcp = {
  // `write`: a lost request is never sent again; a read is retried once on a new session.
  // `timeoutMs` and `signal` bound the whole request (a caller's own deadline); the connection's timeout otherwise.
  request(connection: string, account: string, method: string, params: unknown, o: { write: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<McpOutcome>;
  // Drops every session, so the next request starts a new one.
  reset(): void;
};

const PROTOCOL = "2025-06-18";
// A reply over this is the vendor's answer all the same; the caller says so instead of passing it on.
const MAX_REPLY = 8 * 1024 * 1024;
const Rpc = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.number(), z.string()]), result: z.unknown() }),
  z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.number(), z.string()]).nullable(), error: z.object({ code: z.number(), message: z.string() }) }),
]);
const Initialized = z.object({ protocolVersion: z.string() });

type Session = { id?: string; version: string };
type Posted = { kind: "answer"; status: number; headers: Record<string, string>; rpc?: z.infer<typeof Rpc>; body: string } | Exclude<McpOutcome, { kind: "ok" | "rpc_error" | "http" | "session_ended" }>;

// The JSON-RPC answer to `id` in a response body: plain JSON, or the first matching message of an SSE stream.
function answerIn(body: string, contentType: string, id: number): z.infer<typeof Rpc> | undefined {
  const pick = (v: unknown) => {
    const r = Rpc.safeParse(v);
    return r.success && r.data.id === id ? r.data : undefined;
  };
  if (!contentType.includes("text/event-stream")) {
    try {
      return pick(JSON.parse(body));
    } catch {
      return undefined;
    }
  }
  for (const event of body.replace(/\r\n?/g, "\n").split("\n\n")) {
    const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    try {
      const r = pick(JSON.parse(data));
      if (r) return r;
    } catch {
      // ignore: a non-JSON event is a keep-alive or another message, never the answer.
    }
  }
  return undefined;
}

export function createMcp(d: { target(connection: string): McpTarget | undefined; credentials: Credentials; net: NetPolicy }): Mcp {
  const sessions = new Map<string, Promise<Session>>();
  let next = 1;

  // One POST. The answer is read as it streams, and the request ends once the message answering it arrives.
  async function post(t: McpTarget, auth: Record<string, string>, s: Session | undefined, msg: { method: string; params?: unknown; id?: number }, outer?: AbortSignal): Promise<Posted> {
    const headers: Record<string, string> = {
      ...t.headers,
      ...auth,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": s?.version ?? PROTOCOL,
      ...(s?.id ? { "mcp-session-id": s.id } : {}),
    };
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    let connected = false;
    let status = 0;
    let got: Record<string, string> = {};
    let text = "";
    let rpc: z.infer<typeof Rpc> | undefined;
    const ctrl = new AbortController();
    if (outer?.aborted) return { kind: "not_sent", why: "the call ended" };
    outer?.addEventListener("abort", () => ctrl.abort(), { once: true });
    let over = false;
    try {
      await d.net.request(new URL(t.url), {
        method: "POST",
        headers,
        body,
        timeoutMs: t.timeoutMs,
        maxBytes: MAX_REPLY,
        signal: ctrl.signal,
        onConnect: () => (connected = true),
        onResponse: (st, h) => ((status = st), (got = h)),
        onData: (chunk) => {
          text += chunk;
          if (text.length > MAX_REPLY) {
            over = true;
            ctrl.abort();
          } else if (msg.id !== undefined && (got["content-type"] ?? "").includes("text/event-stream") && /\r?\n\r?\n/.test(text)) {
            rpc = answerIn(text, "text/event-stream", msg.id);
            if (rpc) ctrl.abort();
          }
        },
      });
    } catch (err) {
      if (over) return { kind: "too_big", bytes: text.length };
      // The stream was ended here on purpose, once its answer arrived.
      if (!rpc) {
        const why = err instanceof Error ? err.message : String(err);
        return connected ? { kind: "lost", why } : { kind: "not_sent", why };
      }
    }
    if (msg.id !== undefined && !rpc) rpc = answerIn(text, got["content-type"] ?? "", msg.id);
    return { kind: "answer", status, headers: got, ...(rpc ? { rpc } : {}), body: text };
  }

  // initialize, then initialized: a failure here sent no request of the caller's.
  async function open(t: McpTarget, auth: Record<string, string>): Promise<Session> {
    const id = next++;
    const r = await post(t, auth, undefined, { id, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "aidenhq", version: "1" } } });
    if (r.kind !== "answer") throw new Error(`initialize: ${"why" in r ? r.why : "the reply is too large"}`);
    if (r.status < 200 || r.status > 299 || !r.rpc || !("result" in r.rpc)) throw new Error(`initialize: the server answered ${r.status} ${r.body.slice(0, 200)}`);
    const init = Initialized.safeParse(r.rpc.result);
    const s: Session = { version: init.success ? init.data.protocolVersion : PROTOCOL, ...(r.headers["mcp-session-id"] ? { id: r.headers["mcp-session-id"] } : {}) };
    const note = await post(t, auth, s, { method: "notifications/initialized" });
    if (note.kind !== "answer" || note.status < 200 || note.status > 299) throw new Error("initialized: the server did not accept it");
    return s;
  }

  return {
    async request(connection, account, method, params, o) {
      const target = d.target(connection);
      if (!target) return { kind: "not_sent", why: `${connection} is not an MCP connection of a loaded module` };
      // One deadline for the whole call: opening a session, the request and a read's one retry share it.
      const deadline = Date.now() + Math.max(1, o.timeoutMs ?? target.timeoutMs);
      const t = () => ({ ...target, timeoutMs: Math.max(1, deadline - Date.now()) });
      // Waits for `p` only until this call's deadline or end; undefined when the call ends first.
      const bounded = async <T>(p: Promise<T>): Promise<T | undefined> => {
        if (o.signal?.aborted || Date.now() >= deadline) return undefined;
        let stop: () => void = () => undefined;
        const ended = new Promise<undefined>((resolve) => (stop = () => resolve(undefined)));
        const timer = setTimeout(stop, Math.max(1, deadline - Date.now()));
        o.signal?.addEventListener("abort", stop, { once: true });
        try {
          return await Promise.race([p, ended]);
        } finally {
          clearTimeout(timer);
          o.signal?.removeEventListener("abort", stop);
        }
      };
      let auth: Record<string, string> = {};
      if (target.credential) {
        // A credential goes only over https (tests' net policy may allow plain http).
        if (new URL(target.url).protocol !== "https:" && !d.net.allowHttp) return { kind: "not_sent", why: `${connection}'s server is not https, so its credential is not sent` };
        // The lookup (a refresh, perhaps) is held to the call's deadline and end like the exchange itself.
        const h = await bounded(
          d.credentials.headers({ connection, account }).catch((err: unknown) => {
            console.error(`modhost: the credential of ${connection} could not be had`, err);
            return undefined;
          }),
        );
        if (!h) return { kind: "not_sent", why: `${connection} has no credential for account ${account}: connect it in Settings → Connections` };
        auth = h;
      }
      const key = `${connection}\0${account}`;
      const session = async (): Promise<Session | { why: string }> => {
        if (o.signal?.aborted || Date.now() >= deadline) return { why: "the call ended before a session was opened" };
        let s = sessions.get(key);
        if (!s) {
          const opening = open(t(), auth);
          s = opening;
          sessions.set(key, opening);
          // A failed open is let go whoever is still waiting on it, never a replacement opened since.
          opening.catch(() => {
            if (sessions.get(key) === opening) sessions.delete(key);
          });
        }
        // A session other calls share is waited for only until this call's own deadline or end.
        const got = await bounded(s.then((v): Session | { why: string } => v, (err: unknown) => ({ why: err instanceof Error ? err.message : String(err) })));
        return got ?? { why: "the call ended while its session was opening" };
      };
      const once = async (): Promise<Posted | { kind: "session_ended" }> => {
        const s = await session();
        if ("why" in s) return { kind: "not_sent", why: s.why };
        if (o.signal?.aborted || Date.now() >= deadline) return { kind: "not_sent", why: "the call ended before its request was sent" };
        const r = await post(t(), auth, s, { id: next++, method, params }, o.signal);
        // A dead session, or a request that may have died with one, starts a new session next time.
        const ended = r.kind === "answer" && r.status === 404 && s.id !== undefined;
        // A 2xx that closed without the reply is a lost request, which a read may ask again.
        const unanswered = r.kind === "answer" && r.status >= 200 && r.status <= 299 && !r.rpc;
        if (ended || unanswered || r.kind === "lost") sessions.delete(key);
        if (ended) return { kind: "session_ended" };
        return unanswered ? { kind: "lost", why: "the server answered without a reply to the request" } : r;
      };
      let r = await once();
      // A read is asked again once on a new session. A write never is: it may already have acted.
      if (!o.write && (r.kind === "session_ended" || r.kind === "lost")) r = await once();
      if (r.kind !== "answer") return r;
      // An HTTP rejection carries its status whatever JSON-RPC error rides with it.
      if (r.status < 200 || r.status > 299) return { kind: "http", status: r.status, body: (r.rpc && "error" in r.rpc ? r.rpc.error.message : r.body).slice(0, 2000) };
      if (r.rpc && "error" in r.rpc) return { kind: "rpc_error", code: r.rpc.error.code, message: r.rpc.error.message };
      if (!r.rpc) return { kind: "lost", why: "the server answered without a reply to the request" };
      return { kind: "ok", result: r.rpc.result };
    },
    reset: () => sessions.clear(),
  };
}
