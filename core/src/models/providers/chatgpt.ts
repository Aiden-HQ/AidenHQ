import { z } from "zod";
import { refusalStatus, spent } from "../outcome.ts";
import { PLAN_TERMS, type CatalogModel, type Classified, type Item, type Picks, type Provider, type RequestBody } from "../types.ts";
import { AccountChanged, RefreshError, accountHeaders, createRefresher, read, same, usable, type TokenPorts, type TokenSet } from "./chatgpt-tokens.ts";
import { errText } from "../../kinds/index.ts";

const API = "https://chatgpt.com/backend-api/codex";
// Fields the Codex backend rejects, plus OpenRouter's own.
const STRIP = ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "prompt", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation", "user", "service_tier", "provider", "cache_control", "usage"];
// Other efforts move to the nearest one the backend takes.
const EFFORT: Record<string, string> = { none: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };
const DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
const SKEW_MS = 120_000;
const CATALOG_MS = 300_000;
// Third-party harnesses identify themselves to the Codex backend.
const IDENTITY = { originator: "aidenhq", "user-agent": "AidenHQ" };

/** API-equivalent estimates (USD per million tokens): the plan bills nothing per call, but the spend limit still applies. */
const LUNA = { in: 0.5, cachedIn: 0.05, out: 4, output: 128_000 };
const SOL = { in: 5, cachedIn: 0.5, out: 30, output: 128_000 };
const priceOf = (id: string): CatalogModel => ({ id, ...(/-luna(-|$)/.test(id) ? LUNA : SOL) });

const json = (status: number, code: string, message: string) =>
  new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json" } });

const Part = z.looseObject({ text: z.string().optional() });
const InputItem = z.looseObject({ role: z.string().optional(), type: z.string().optional(), content: z.union([z.string(), z.array(Part)]).optional() });
const textOf = (i: z.infer<typeof InputItem>) => (typeof i.content === "string" ? i.content : (i.content ?? []).map((p) => p.text ?? "").join(""));

/** The body the Codex backend takes: `instructions` required, the leading system items folded into it, refused fields stripped. */
function toCodex(body: RequestBody): RequestBody {
  const b: RequestBody = { ...body };
  for (const k of STRIP) delete b[k];
  const items: Item[] = Array.isArray(b["input"]) ? b["input"].filter((i): i is Item => typeof i === "object" && i !== null) : [];
  const lead: string[] = typeof b["instructions"] === "string" && b["instructions"].trim() ? [b["instructions"]] : [];
  let at = 0;
  for (; at < items.length; at++) {
    const i = InputItem.safeParse(items[at]);
    if (!i.success || (i.data.role !== "system" && i.data.role !== "developer") || i.data.type === "function_call_output") break;
    lead.push(textOf(i.data));
  }
  b["instructions"] = lead.filter(Boolean).join("\n\n") || DEFAULT_INSTRUCTIONS;
  b["input"] = items.slice(at).map((i) => (i["role"] === "system" ? { ...i, role: "developer" } : i));
  const r = z.looseObject({ effort: z.string() }).safeParse(b["reasoning"]);
  if (r.success) b["reasoning"] = { ...r.data, effort: EFFORT[r.data.effort] ?? "medium" };
  b["store"] = false;
  b["stream"] = true;
  return b;
}

const ErrFields = z.looseObject({
  code: z.unknown().optional(),
  type: z.unknown().optional(),
  message: z.unknown().optional(),
  resets_at: z.unknown().optional(),
  resets_in_seconds: z.unknown().optional(),
  plan_type: z.unknown().optional(),
});
const ErrBody = ErrFields.extend({ error: ErrFields.optional(), response: z.looseObject({ error: ErrFields.optional(), usage: z.unknown().optional() }).optional(), detail: z.unknown().optional() });

/** A stream's failure event the vendor refused before it ran anything: a numeric 4xx code (not a timeout) and no usage reported. */
function refusedInBand(text: string): boolean {
  try {
    const p = ErrBody.safeParse(JSON.parse(text));
    if (!p.success) return false;
    const e = p.data.error ?? p.data.response?.error ?? p.data;
    return refusalStatus(Number(e.code)) && !spent(p.data.response?.usage);
  } catch {
    return false;
  }
}

function classifyChatGPT(status: number, text: string, now: number): Classified {
  return { ...readChatGPT(status, text, now), refused: refusedInBand(text) };
}

function readChatGPT(status: number, text: string, now: number): Classified {
  let raw: unknown = {};
  try {
    raw = JSON.parse(text);
  } catch {
    raw = {};
  }
  const p = ErrBody.safeParse(raw);
  const j = p.success ? p.data : {};
  const detail = "detail" in j ? ErrFields.safeParse(j.detail) : undefined;
  const e = ("error" in j ? j.error : undefined) ?? ("response" in j ? j.response?.error : undefined) ?? (detail?.success ? detail.data : undefined) ?? j;
  const code = String(e.code ?? e.type ?? "");
  const said = typeof e.message === "string" ? e.message : "detail" in j && typeof j.detail === "string" ? j.detail : "";
  const message = (said || text.slice(0, 200) || `ChatGPT answered ${status}`).slice(0, 500);
  const resets = Number(e.resets_at) > 0 ? Number(e.resets_at) * 1000 : Number(e.resets_in_seconds) > 0 ? now + Number(e.resets_in_seconds) * 1000 : 0;
  const resetAt = resets ? { resetAt: new Date(resets).toISOString() } : {};
  if (code === "usage_limit_reached" || code === "quota" || (status === 429 && resets)) {
    return { kind: "quota", message: `Your ChatGPT plan's Codex limit is reached${e.plan_type ? ` (${String(e.plan_type).toLowerCase()})` : ""}.`, ...resetAt };
  }
  if (code === "usage_not_included" || code === "ineligible") return { kind: "auth", message: "This ChatGPT plan doesn't include Codex." };
  // Only a 401 or an explicit auth code is a lost sign-in: a bare 403 (a firewall, a model the plan lacks) must never pause every agent.
  if (code === "auth" || status === 401) return { kind: "auth", message };
  if (code === "unsupported") return { kind: "request", message };
  if (status < 400 || status === 408 || status === 409 || status === 429 || status >= 500 || code === "unavailable") return { kind: "transient", message };
  return { kind: "request", message };
}

const version = (id: string, family: string) => {
  const m = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`).exec(id);
  return m?.[1]?.split(".").map(Number);
};
const newer = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
};
const newest = (ids: string[], family: string) =>
  ids
    .map((id) => ({ id, v: version(id, family) }))
    .filter((x): x is { id: string; v: number[] } => x.v !== undefined)
    .sort((x, y) => newer(y.v, x.v))[0]?.id;

const ModelRow = z.looseObject({ slug: z.string().min(1), visibility: z.unknown().optional(), priority: z.unknown().optional() });
const ModelList = z.looseObject({ models: z.array(z.unknown()).optional() });

export function createChatGPT(o: TokenPorts & { apiBase?: string }): Provider {
  const api = o.apiBase ?? API;
  const f = o.fetch ?? fetch;
  const refresh = createRefresher(o);
  let catalog: { at: number; account: string; ids: string[] } | undefined;
  // One login is one workspace and one member: each sees its own catalog.
  const login = () => {
    const t = read(o.store);
    return t ? `${t.account_id}:${t.user}` : "";
  };

  async function access(): Promise<TokenSet> {
    const t = read(o.store);
    if (!usable(t)) throw new RefreshError(true, t ? "the ChatGPT sign-in ended: sign in again" : "not signed in to ChatGPT");
    if (t.expires_at - o.now() > SKEW_MS) return t;
    const next = await refresh(t.access_token);
    // A refresh that returns another account is refused before the body goes anywhere.
    if (!same(next, t)) throw new AccountChanged();
    return next;
  }
  const failure = (e: unknown) =>
    e instanceof AccountChanged
      ? json(409, "account_changed", "the ChatGPT account changed while this request ran")
      : e instanceof RefreshError && !e.terminal
        ? json(503, "unavailable", e.message)
        : json(401, "auth", errText(e));

  /** A 401 refreshes once and tries again, never on another account. */
  async function call(method: "GET" | "POST", path: string, body: string | undefined, signal: AbortSignal): Promise<Response> {
    let t: TokenSet;
    try {
      t = await access();
    } catch (e) {
      return failure(e);
    }
    const go = (t: TokenSet) =>
      f(`${api}${path}`, {
        method,
        signal,
        ...(body ? { body } : {}),
        headers: {
          authorization: `Bearer ${t.access_token}`,
          ...accountHeaders(t),
          ...IDENTITY,
          ...(body ? { "content-type": "application/json", accept: "text/event-stream", "openai-beta": "responses=experimental" } : { accept: "application/json" }),
        },
      });
    const res = await go(t);
    if (res.status !== 401) return res;
    await res.body?.cancel().catch(() => undefined);
    try {
      const next = await refresh(t.access_token);
      if (!same(next, t)) return failure(new AccountChanged());
      t = next;
    } catch (e) {
      return failure(e);
    }
    return go(t);
  }

  return {
    id: "chatgpt",
    terms: PLAN_TERMS,
    // The backend refuses max_output_tokens, so the whole ceiling is reserved.
    boundsOutput: false,
    catalogKey: login,
    picks(): Picks {
      // Another login's catalog never picks for this one.
      const ids = catalog?.account === login() ? (catalog?.ids ?? []) : [];
      const luna = newest(ids, "luna") ?? (ids.includes("gpt-6-luna") || !ids.length ? "gpt-6-luna" : (ids[0] ?? "gpt-6-luna"));
      const sol = newest(ids, "sol");
      const pro = read(o.store)?.plan === "pro";
      return {
        default: { model: pro && sol ? sol : luna, effort: "" },
        checker: { model: luna, effort: "" },
        advisor: { model: sol ?? luna, effort: "high" },
        vision: { model: sol ?? luna, effort: "medium" },
      };
    },
    async prices(): Promise<CatalogModel[]> {
      const account = login();
      if (catalog?.account === account && o.now() - catalog.at < CATALOG_MS) return catalog.ids.map(priceOf);
      let rows: z.infer<typeof ModelRow>[] = [];
      // Newest client first, the ungated sentinel when that answer is empty.
      for (const v of ["99.0.0", "0.0.0"]) {
        const res = await call("GET", `/models?client_version=${v}`, undefined, AbortSignal.timeout(20_000));
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        const list = ModelList.safeParse(await res.json());
        rows = (list.success ? (list.data.models ?? []) : []).flatMap((m) => {
          const r = ModelRow.safeParse(m);
          return r.success ? [r.data] : [];
        });
        if (rows.length) break;
      }
      const rank = (p: unknown) => (typeof p === "number" && Number.isFinite(p) ? p : 1e4);
      // The backend refuses -pro models.
      const ids = [...new Set(rows.filter((m) => !/^hid(e|den)$/i.test(String(m.visibility ?? "")) && !m.slug.endsWith("-pro")).sort((x, y) => rank(x.priority) - rank(y.priority)).map((m) => m.slug))];
      if (!ids.length) throw new Error("the ChatGPT models list came back empty");
      if (login() !== account) throw new Error("the ChatGPT login changed while its models list loaded");
      catalog = { at: o.now(), account, ids };
      return ids.map(priceOf);
    },
    send(body, x) {
      return call("POST", "/responses", JSON.stringify(toCodex(body)), x.signal);
    },
    classify: (status, text) => classifyChatGPT(status, text, o.now()),
  };
}
