// ChatGPT (a ChatGPT plan through the Codex backend, as Hermes Agent and OpenClaw use it) as the gateway's provider
// (kernel/src/gateway/providers.ts Adapter; docs/design/chatgpt-codex-backend.md). Only POST chatgpt.com/backend-api/codex/responses
// (store:false, stream:true, done at response.completed) with the plan's token and its account headers, the catalog from
// GET …/models. This is the only code that reads or refreshes the token set (tokens.ts). Calls are billed to the plan: prices.ts
// is an estimate.
import type { Adapter, AdapterDeps } from "../../../kernel/src/gateway/providers.ts";
import { ProviderError, type CatalogModel, type Picks, type Route } from "../../../kernel/sdk/src/provider.ts";
import { errorKind } from "../../../kernel/sdk/src/responses.ts";
import { priceOf } from "./prices.ts";
import { API, RefreshError, accountHeaders, read, refresh, same, usable, type Opts, type Store, type TokenSet } from "./tokens.ts";

/** Fields the Codex backend rejects (Hermes codex.py build_kwargs sends none of them), plus the gateway's and OpenRouter's own. */
const STRIP = ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "prompt", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation", "user", "service_tier", "provider", "cache_control", "usage"];
/** The efforts the backend takes; others move to the nearest one (Hermes clamp_effort). */
const EFFORT: Record<string, string> = { none: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };
/** A catalog row's priority (lower first); missing or invalid last. */
const rank = (p: unknown) => (typeof p === "number" && Number.isFinite(p) ? p : 1e4);
const DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
const CATALOG_MS = 300_000;
const SKEW_MS = 120_000;
/** Third-party harnesses identify themselves to the Codex backend (Hermes codex_headers, OpenClaw buildBaseCodexHeaders). */
const IDENTITY = { originator: "aidenhq", "user-agent": "AidenHQ" };

const json = (status: number, code: string, message: string) => new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json" } });
/** The sign-in changed mid-request: request-local (the new sign-in stays in use), never a replay on another account. */
class AccountChanged extends Error {}

/** `gpt-6.1-sol` → [6, 1]; a model that isn't a family's numbered release → undefined. */
const version = (id: string, family: string) => { const m = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`).exec(id); return m ? m[1]!.split(".").map(Number) : undefined; };
const newer = (a: number[], b: number[]) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); return 0; };
const newest = (ids: string[], family: string) => ids.filter((i) => version(i, family)).sort((x, y) => newer(version(y, family)!, version(x, family)!))[0];

/** A text item's text (a string, or its input_text parts). */
const textOf = (i: Record<string, unknown>) => typeof i.content === "string" ? i.content : Array.isArray(i.content) ? i.content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("") : "";

/**
 * A gateway Responses body → the Codex backend's: `instructions` required (the caller's, then the leading system and developer
 * items' text, as Hermes takes the first system message), the rest of the input as it came (a later system item as developer),
 * tools flat as Codex CLI sends them, store off and streamed, and the fields the backend rejects removed.
 */
export function toCodex(body: Record<string, unknown>): Record<string, unknown> | { refused: string } {
  if (body.previous_response_id) return { refused: "ChatGPT stores nothing: send the whole input on each turn, not previous_response_id" };
  const b: Record<string, unknown> = { ...body };
  for (const k of STRIP) delete b[k];
  let input = typeof b.input === "string" ? [{ role: "user", content: b.input }] : Array.isArray(b.input) ? [...(b.input as Record<string, unknown>[])] : [];
  const lead: string[] = typeof b.instructions === "string" && b.instructions.trim() ? [b.instructions] : [];
  while (input.length && (input[0]?.role === "system" || input[0]?.role === "developer") && input[0]?.type !== "function_call_output") lead.push(textOf(input.shift()!));
  input = input.map((i) => (i && typeof i === "object" && i.role === "system" ? { ...i, role: "developer" } : i));
  b.instructions = lead.filter(Boolean).join("\n\n") || DEFAULT_INSTRUCTIONS;
  b.input = input;
  const r = b.reasoning as { effort?: unknown } | undefined;
  if (r && typeof r === "object" && typeof r.effort === "string") b.reasoning = { ...r, effort: EFFORT[r.effort] ?? "medium" };
  b.store = false;
  b.stream = true;
  return b;
}

export function createAdapter(deps: Pick<AdapterDeps, "secret" | "saveSecret" | "log" | "now" | "env">, o: Opts = {}): Adapter {
  const s: Store = deps;
  const api = o.apiBase ?? API;
  const f = o.fetch ?? fetch;
  let cached: { at: number; account: string; list: CatalogModel[] } | undefined;

  /**
   * A live access token: refreshed before it expires. A refresh that returns another account (a sign-in swapped while it ran) is
   * rejected here, before the request's body goes anywhere, so one account's prompt never reaches another.
   */
  async function access(): Promise<TokenSet> {
    const t = read(s);
    if (!usable(t)) throw new RefreshError(true, t ? "the ChatGPT sign-in ended or is from the old sign-in: sign in again" : "not signed in to ChatGPT");
    if (t.expires_at - deps.now() > SKEW_MS) return t;
    const next = await refresh(s, o, t.access_token);
    if (!same(next, t)) throw new AccountChanged();
    return next;
  }
  /** The request with the plan token and its account headers; a 401 refreshes once and tries again. A login that ended answers as `auth`, a refresh that failed in passing as `unavailable`. */
  async function send(method: "GET" | "POST", path: string, body: string | undefined, signal: AbortSignal): Promise<Response> {
    let t: TokenSet;
    try { t = await access(); } catch (e) { return failure(e); }
    const go = (t: TokenSet) => f(`${api}${path}`, {
      method, signal, ...(body ? { body } : {}),
      headers: { authorization: `Bearer ${t.access_token}`, ...accountHeaders(t), ...IDENTITY, ...(body ? { "content-type": "application/json", accept: "text/event-stream", "openai-beta": "responses=experimental" } : { accept: "application/json" }) },
    });
    let res = await go(t);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      try {
        const next = await refresh(s, o, t.access_token);
        if (!same(next, t)) return json(409, "account_changed", "the ChatGPT account changed while this request ran"); // request-local: never replay one login's request on another
        t = next;
      } catch (e) { return failure(e); }
      res = await go(t);
    }
    return res;
  }
  const failure = (e: unknown) => e instanceof AccountChanged ? json(409, "account_changed", "the ChatGPT account changed while this request ran") : e instanceof RefreshError && !e.terminal ? json(503, "unavailable", e.message) : json(401, "auth", e instanceof Error ? e.message : String(e));

  const a: Adapter = {
    id: "chatgpt",
    billing: "plan",
    // The backend rejects max_output_tokens (STRIP removes it), so the gateway must reserve the model's whole output ceiling.
    boundsOutput: false,
    // A session takes live input on opencode over the Responses route; every other profile runs Codex.
    engine: { default: "codex-openrouter", session: "opencode" },
    routes: ["responses"],
    concurrency: { max: 4, interactive: 1 },
    manageUrl: "https://chatgpt.com/codex/settings/usage",
    // A saved login of any kind lets the call run, so one that no longer works answers `auth` (the provider pauses and the owner
    // is asked to sign in again) rather than a silent 503.
    unready: () => (read(s) ? undefined : "ChatGPT isn't signed in"),
    // The saved login's generation: a pause and its unpause are fenced by it. A set written before generations existed has none,
    // so its pauses are unfenced as before.
    credential: () => read(s)?.generation,
    async catalog() {
      const account = read(s)?.account_id ?? "";
      if (cached?.account === account && deps.now() - cached.at < CATALOG_MS) return cached.list;
      try {
        // Newest client first, the ungated sentinel when that answer is empty (Hermes model_metadata._codex_catalog_urls).
        let rows: Record<string, unknown>[] = [];
        for (const v of ["99.0.0", "0.0.0"]) {
          const res = await send("GET", `/models?client_version=${v}`, undefined, AbortSignal.timeout(20_000));
          if (!res.ok) { await res.body?.cancel().catch(() => {}); continue; }
          rows = ((await res.json()) as { models?: Record<string, unknown>[] }).models ?? [];
          if (rows.length) break;
        }
        const seen = new Set<string>();
        const list = rows
          .filter((m) => typeof m.slug === "string" && m.slug && !/^hid(e|den)$/i.test(String(m.visibility ?? "")) && !String(m.slug).endsWith("-pro")) // ChatGPT's backend refuses -pro (Hermes #52492)
          .sort((x, y) => rank(x.priority) - rank(y.priority))
          .filter((m) => !seen.has(m.slug as string) && seen.add(m.slug as string))
          .map((m): CatalogModel => {
            const id = m.slug as string, p = priceOf(id);
            const context = Number(m.context_window ?? m.max_context_window) || 272_000;
            return { id, name: typeof m.display_name === "string" && m.display_name ? m.display_name : id, provider: "openai", created: 0, context, output: p.max_output, in: p.in, cached_in: p.cached_in, out: p.out, tools: true, reasoning: true };
          });
        if (!list.length) throw new Error("the models list came back empty");
        cached = { at: deps.now(), account, list };
        return list;
      } catch (e) {
        deps.log("chatgpt catalog failed", { err: String((e as Error).message).slice(0, 200) });
        return cached?.account === account ? cached.list : []; // never another account's list
      }
    },
    async price(_route: Route, ids) { return { prices: ids.map(priceOf) }; },
    suggest(c): Picks {
      const ids = c.map((m) => m.id);
      const luna = newest(ids, "luna") ?? (ids.includes("gpt-6-luna") || !ids.length ? "gpt-6-luna" : ids[0]!);
      const sol = newest(ids, "sol");
      const pro = read(s)?.plan === "pro";
      return { default: { model: pro && sol ? sol : luna, effort: "" }, checker: { model: luna, effort: "" }, advisor: { model: sol ?? luna, effort: "high" } };
    },
    async invoke(route, body, { signal }) {
      if (route !== "responses") return json(400, "unsupported", `ChatGPT serves only the Responses route, not ${route}`);
      const b = toCodex(body);
      if ("refused" in b) return json(400, "unsupported", b.refused as string);
      return send("POST", "/responses", JSON.stringify(b), signal);
    },
    classify(status, text) {
      type E = { code?: unknown; type?: unknown; message?: unknown; param?: unknown; resets_at?: unknown; resets_in_seconds?: unknown; plan_type?: unknown };
      let j: E & { error?: E; response?: { error?: E }; detail?: unknown } = {};
      try { j = JSON.parse(text); } catch {}
      const e = j.error ?? j.response?.error ?? j; // a body, a response.failed event, or an error event with its code on top
      const at = status >= 400 ? status : undefined; // an in-band failure rides a 200: the kind's own status then
      const code = String(e.code ?? e.type ?? "");
      const message = String(e.message ?? j.detail ?? (text.slice(0, 200) || `ChatGPT answered ${status}`)).slice(0, 500);
      // The plan's Codex limit (OpenClaw parseCodexError): when it resets, from the epoch seconds or the seconds left.
      const resets = Number(e.resets_at) > 0 ? Number(e.resets_at) * 1000 : Number(e.resets_in_seconds) > 0 ? Date.now() + Number(e.resets_in_seconds) * 1000 : 0;
      if (code === "usage_limit_reached" || (status === 429 && resets)) return new ProviderError("quota", `Your ChatGPT plan's Codex limit is reached${e.plan_type ? ` (${String(e.plan_type).toLowerCase()})` : ""}.`, { ...(at ? { status: at } : {}), ...(resets ? { resetAt: new Date(resets).toISOString() } : {}) });
      if (code === "usage_not_included") return new ProviderError("ineligible", "This ChatGPT plan doesn't include Codex.", at ? { status: at } : {});
      const kind = errorKind(code);
      if (kind) return new ProviderError(kind, message, { ...(at ? { status: at } : {}), ...(typeof e.param === "string" ? { param: e.param } : {}) });
      if (status === 401 || status === 403) return new ProviderError("auth", message, { status });
      if (status === 503) return new ProviderError("unavailable", message, { status });
      return undefined;
    },
    async probe(model) {
      // The backend takes no max_output_tokens, so the probe is a short prompt read to the response.completed event.
      try {
        const res = await a.invoke("responses", { model, input: [{ role: "user", content: "Say OK." }] }, { signal: AbortSignal.timeout(60_000), headers: {} });
        if (!res.ok) return a.classify(res.status, await res.text()) ?? new ProviderError("unavailable", `ChatGPT answered ${res.status}`, { status: res.status });
        const rd = res.body!.getReader(), dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await rd.read();
          if (done) return new ProviderError("unavailable", "ChatGPT's answer ended before response.completed");
          buf += dec.decode(value, { stream: true });
          const events = buf.split(/\r?\n\r?\n/);
          buf = events.pop()!;
          for (const ev of events) {
            const data = ev.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
            let j: { type?: string } = {};
            try { j = JSON.parse(data); } catch { continue; }
            if (j.type === "response.completed") { void rd.cancel().catch(() => {}); return true; }
            if (j.type === "response.failed" || j.type === "error") { void rd.cancel().catch(() => {}); return a.classify(res.status, data) ?? new ProviderError("unavailable", "ChatGPT's answer failed"); }
          }
        }
      } catch (e) {
        return new ProviderError("unavailable", `ChatGPT unreachable (${(e as Error).message})`);
      }
    },
  };
  return a;
}
