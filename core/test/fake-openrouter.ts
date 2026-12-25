// A scripted Responses server on an ephemeral port: OpenRouter, and (with `prefix`) the Codex backend. Every request body is recorded.
import { createOpenRouter } from "../src/models/index.ts";

/** OpenRouter's role picks, as its provider reports them. */
export const OPENROUTER_PICKS = createOpenRouter({ secret: { secret: () => "" } }).picks();

export type Reply = {
  status?: number;
  headers?: Record<string, string>;
  /** A plain body (an error answer); otherwise `events` are streamed as SSE. */
  body?: string;
  events?: Record<string, unknown>[];
  /** Waits before the response headers. */
  headersMs?: number;
  /** Holds the response headers until this settles (a race a test orders itself, with no clock). */
  headersGate?: Promise<void>;
  /** Waits before the first event. */
  firstEventMs?: number;
  /** Sends this many events, then stays open and silent. */
  hangAfter?: number;
};
/** `at` is when the request's headers arrived, on this process's `performance` clock. */
export type Recorded = { path: string; body: Record<string, unknown>; headers: Headers; at: number };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frame = (e: Record<string, unknown>) => `event: ${String(e["type"])}\ndata: ${JSON.stringify(e)}\n\n`;

export function usage(o: { input?: number; cached?: number; output?: number; cost?: number } = {}) {
  return {
    input_tokens: (o.input ?? 100) + (o.cached ?? 0),
    input_tokens_details: { cached_tokens: o.cached ?? 0 },
    output_tokens: o.output ?? 10,
    ...(o.cost === undefined ? {} : { cost: o.cost }),
  };
}
export const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
export const fnCall = (callId: string, name: string, args: string) => ({ type: "function_call", call_id: callId, name, arguments: args });

/** A finished answer: one delta per text, each output item done, then `response.completed` with usage. */
export function answer(text: string, o: { items?: Record<string, unknown>[]; cost?: number; model?: string } = {}): Record<string, unknown>[] {
  const items = o.items ?? [message(text)];
  return [
    { type: "response.created", response: { status: "in_progress" } },
    ...(text ? [{ type: "response.output_text.delta", delta: text }] : []),
    ...items.map((item) => ({ type: "response.output_item.done", item })),
    { type: "response.completed", response: { model: o.model ?? "served-model", status: "completed", usage: usage(o.cost === undefined ? {} : { cost: o.cost }) } },
  ];
}

// `route` answers a request before the shared script (a per-caller script, keyed by its headers); `path` is after the prefix (`/responses`, `/messages`, …).
export function fakeServer(o: { prefix?: string; models?: unknown; /** The hosts that keep nothing, read at each ask. */ zdr?: () => unknown[]; /** The zero-data-retention list refuses instead. */ zdrFails?: { status: number; body?: unknown }; modelsMs?: number; token?: () => unknown; /** The token endpoint refuses instead (a revoked refresh token). */ tokenFails?: { status: number; body: unknown }; route?: (headers: Headers, body: Record<string, unknown>, path: string) => Reply | undefined } = {}) {
  const prefix = o.prefix ?? "/api/v1";
  const requests: Recorded[] = [];
  const served = new Map<string, { name: string; lag: number }>();
  const slugs = new Map<string, string>();
  const script: Reply[] = [];
  const open: ReadableStreamDefaultController<Uint8Array>[] = [];
  const enc = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const at = performance.now();
      const url = new URL(req.url);
      const path = url.pathname.slice(prefix.length);
      if (req.method === "GET" && path === "/models") {
        if (o.modelsMs) await sleep(o.modelsMs);
        return Response.json(o.models ?? { data: [] });
      }
      if (req.method === "GET" && path === "/endpoints/zdr") {
        if (o.zdrFails) return Response.json(o.zdrFails.body ?? {}, { status: o.zdrFails.status });
        return Response.json({ data: o.zdr?.() ?? [] });
      }
      if (path === "/oauth/token") {
        requests.push({ path, body: {}, headers: req.headers, at });
        if (o.tokenFails) return Response.json(o.tokenFails.body, { status: o.tokenFails.status });
        return Response.json(o.token?.() ?? {}, { status: o.token ? 200 : 400 });
      }
      if (req.method === "GET" && path === "/providers") return Response.json({ data: [...slugs].map(([name, slug]) => ({ name, slug })) });
      if (req.method === "GET" && path === "/generation") {
        // A generation's record names its upstream once it appears (`lag`: how many asks find none yet).
        const g = served.get(url.searchParams.get("id") ?? "");
        if (g && g.lag-- > 0) return Response.json({ error: { message: "not found" } }, { status: 404 });
        return Response.json({ data: { total_cost: 0.5, ...(g ? { provider_name: g.name } : {}) } });
      }
      const raw: unknown = await req.json();
      const body = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.fromEntries(Object.entries(raw)) : {};
      requests.push({ path, body, headers: req.headers, at });
      const r = o.route?.(req.headers, body, path) ?? script.shift() ?? { events: answer("ok") };
      if (r.headersMs) await sleep(r.headersMs);
      if (r.headersGate) await r.headersGate;
      if (r.body !== undefined || !r.events) return new Response(r.body ?? "", { status: r.status ?? 500, ...(r.headers ? { headers: r.headers } : {}) });
      const events = r.events;
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          open.push(c);
          if (r.firstEventMs) await sleep(r.firstEventMs);
          for (const [i, e] of events.entries()) {
            if (r.hangAfter !== undefined && i >= r.hangAfter) return;
            c.enqueue(enc.encode(frame(e)));
          }
          c.close();
        },
      });
      return new Response(stream, { status: r.status ?? 200, headers: { "content-type": "text/event-stream", ...r.headers } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}${prefix}`,
    requests,
    reply: (...r: Reply[]) => void script.push(...r),
    /** Which upstream OpenRouter's record of generation `id` names (a display name; its provider list gives `slug`), after `lag` asks that find no record. */
    served: (id: string, name: string, slug: string, lag = 0) => void (served.set(id, { name, lag }), slugs.set(name, slug)),
    stop: async () => {
      for (const c of open) {
        try {
          c.close();
        } catch {
          // Already closed.
        }
      }
      await server.stop(true);
    },
  };
}

/** An OpenRouter models list entry priced per token, as OpenRouter lists it. */
export const listed = (id: string, o: { prompt?: number; completion?: number; ceiling?: number; alias?: string } = {}) => ({
  id,
  pricing: { prompt: String(o.prompt ?? 1e-6), completion: String(o.completion ?? 2e-6) },
  context_length: 200_000,
  top_provider: { max_completion_tokens: o.ceiling ?? 64_000 },
  ...(o.alias ? { alias_target: { slug: o.alias } } : {}),
});

/** One OpenRouter `/endpoints/zdr` entry, as the public list gives it. */
export const endpoint = (model_id: string, max_completion_tokens: number, o: { safetyRetention?: boolean } = {}) => ({
  model_id,
  tag: `host/${model_id}`,
  pricing: { prompt: "0.000001" },
  safety_retention: o.safetyRetention ?? false,
  max_completion_tokens,
});
