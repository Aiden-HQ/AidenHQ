// OpenRouter's sign-in on the model step (/setup/model), the models-openrouter module's, run in the kernel's process: the
// kernel's admin listener (127.0.0.1:3120) serves its pages and routes, signed in, and holds the vault; this holds the flow.
// Connect is OpenRouter's OAuth PKCE (openrouter.ai/docs/use-cases/oauth-pkce): the owner signs in at OpenRouter, which sends a
// one-time code back to /setup/callback/<state>; the code and the verifier kept here become an API key. A pasted key is the other
// way in. Either way one small call to the default model, on the gateway's upstream, proves the key works and has credit; only
// then (or when it only lacks credit) is it saved. The callback carries no session (a cross-site return), so its state is the
// only thing it is trusted by: random, bound to the owner's account that made it, spent on first use and gone after 10 minutes.
import { createHash, randomBytes } from "node:crypto";
import type { Signin, SigninDeps } from "../../../kernel/src/gateway/providers.ts";
import { PICKS, UPSTREAM } from "./adapter.ts";

const b64url = (b: Buffer) => b.toString("base64url");
/** The upstream API base (the gateway's, AIDENHQ_GATEWAY_UPSTREAM) without its /api/v1, for the browser's /auth page. */
const site = (upstream: string) => upstream.replace(/\/api\/v1\/?$/, "");

/** The authorization URL for this callback, and the verifier the exchange needs (kept server-side). */
export function startPkce(callback: string, o: { upstream?: string; state?: string } = {}): { url: string; verifier: string } {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({ callback_url: callback, code_challenge: challenge, code_challenge_method: "S256", key_label: "AidenHQ", ...(o.state ? { state: o.state } : {}) });
  return { url: `${site(o.upstream ?? UPSTREAM)}/auth?${q}`, verifier };
}

/**
 * Whether the key works: one in the vault AND the last check of exactly that key passed. The sign-in records each check's
 * outcome (the key's hash, or "failed") next to the key, so a key saved without credit, or replaced, isn't ready until a check
 * of it passes. A key with no record at all predates the model step (ops/setup.sh, an older instance): ready.
 */
export const CHECKED = "openrouter_key_checked";
export function readiness(v: { get: (name: string) => string; exists: (name: string) => boolean; save: (name: string, value: string) => void }) {
  const hash = (k: string) => createHash("sha256").update(k).digest("hex");
  return {
    ready: () => { const k = v.get(MODEL_KEY); return Boolean(k) && (!v.exists(CHECKED) || v.get(CHECKED) === hash(k)); },
    checked: (key: string, ok: boolean) => v.save(CHECKED, ok ? hash(key) : "failed"),
  };
}

/** The code from the callback and its verifier → the API key. */
export async function exchange(code: string, verifier: string, fetchImpl: typeof fetch = fetch, upstream = UPSTREAM): Promise<string> {
  const r = await fetchImpl(`${upstream}/auth/keys`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }), signal: AbortSignal.timeout(20_000) });
  const j = (await r.json().catch(() => ({}))) as { key?: unknown };
  if (!r.ok || typeof j.key !== "string" || !j.key) throw new Error(`OpenRouter answered ${r.status}`);
  return j.key;
}

/** One small Responses call (the route the fleet uses) to the default model with this key: ok, no_credit (402), or error (a refused key, anything else). */
export async function checkModel(key: string, o: { model: string; upstream?: string; fetchImpl?: typeof fetch }): Promise<"ok" | "no_credit" | "error"> {
  const r = await (o.fetchImpl ?? fetch)(`${o.upstream ?? UPSTREAM}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: o.model, input: "Say OK.", max_output_tokens: 16, provider: { zdr: true } }),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined);
  if (!r?.ok) { await r?.body?.cancel().catch(() => {}); return r?.status === 402 ? "no_credit" : "error"; }
  // A usable reply: a completed response, not a failed or empty generation.
  const j = (await r.json().catch(() => ({}))) as { status?: unknown; error?: unknown };
  return j.error || (j.status !== undefined && j.status !== "completed") ? "error" : "ok";
}

/** The vault's model key (the module's provided secret). */
export const MODEL_KEY = "openrouter_key";
const CREDITS = "https://openrouter.ai/settings/credits";
const PENDING_MS = 600_000;
const refused = { ok: false as const, why: "OpenRouter didn't accept a call with that key. Try again, or paste another key." };
const credit = { ok: false as const, why: "Your OpenRouter account needs credit before agents can run. Add credit, then retry.", retry: true as const, link: { label: "Add credit in OpenRouter", href: CREDITS } };

export function createSignin(deps: SigninDeps, o: { fetchImpl?: typeof fetch } = {}): Signin {
  const upstream = deps.env("AIDENHQ_GATEWAY_UPSTREAM", UPSTREAM);
  const state = readiness({ get: deps.secret, exists: deps.exists, save: deps.saveSecret });
  // Pending Connects, by their state: the verifier and the owner who started it.
  const pending = new Map<string, { verifier: string; account: string; at: number }>();
  /** One check with the key; saved when it works or only lacks credit (Retry then needs no new key). */
  async function take(key: string, by: string) {
    const r = await checkModel(key, { model: PICKS.default.model, upstream, ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}) });
    if (r === "error") return refused;
    if (r !== "ok" && state.ready() && key !== deps.secret(MODEL_KEY)) return credit; // a working key stays until its replacement works
    deps.saveSecret(MODEL_KEY, key);
    state.checked(key, r === "ok"); // ready only once a check of this key passed (no credit: Retry checks it again)
    deps.log("model key saved", { by, check: r });
    return r === "ok" ? ({ ok: true } as const) : credit;
  }
  return {
    id: "openrouter",
    label: "OpenRouter",
    blurb: "Pay as you go through OpenRouter, with zero data retention. Paste a key you have, or make one at openrouter.ai/settings/keys. It goes into the vault, read only by the kernel's model gateway.",
    async begin(account, origin) {
      // Connect needs a callback OpenRouter takes: https, or localhost on any port; elsewhere the paste field leads. The origin is
      // empty when the page's Host matched none this listener accepts: no callback, so the paste field leads rather than throwing.
      const host = origin ? new URL(origin).hostname : "";
      if (!origin.startsWith("https://") && host !== "localhost") return { url: "", paste: "key" };
      for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k);
      const id = randomBytes(16).toString("base64url");
      const { url, verifier } = startPkce(`${origin}/setup/callback/${id}`, { upstream, state: id });
      pending.set(id, { verifier, account, at: Date.now() });
      return { url, paste: "key" };
    },
    async finish(account, pasted) {
      const key = pasted.trim() || deps.secret(MODEL_KEY);
      if (!key) return { ok: false, why: "Paste your OpenRouter API key." };
      if (key.length > 300 || /\s/.test(key) || !deps.fits(MODEL_KEY, key)) return { ok: false, why: "That isn't a valid OpenRouter API key." };
      return take(key, `account:${account}`);
    },
    /** OpenRouter's return: the state's pending entry, spent here whatever happens. "" when there is none (a reload, an old or made-up state); a denial carries no code. */
    async callback(id, q) {
      const p = pending.get(id);
      pending.delete(id);
      if (!p) return "";
      const failed = { ok: false as const, why: "OpenRouter didn't connect (cancelled, expired or from another page). Try again." };
      const code = q.get("code") ?? "";
      if (!code || Date.now() - p.at > PENDING_MS) return failed;
      const key = await exchange(code, p.verifier, o.fetchImpl ?? fetch, upstream).catch((e: Error) => (deps.log("openrouter exchange failed", { err: e.message.slice(0, 200) }), ""));
      return key && deps.fits(MODEL_KEY, key) ? take(key, `account:${p.account}`) : failed;
    },
    signedIn: state.ready,
  };
}
