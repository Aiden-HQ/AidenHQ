// Sign in with ChatGPT the way Codex CLI's `codex login --device-auth`, Hermes Agent and OpenClaw do: OpenAI's device-code flow
// for Codex's public client (codex-rs login/src/device_code_auth.rs; Hermes hermes_cli/auth_codex.py). The owner types a short
// code at auth.openai.com/codex/device; this server polls for the authorization code and exchanges it. The new login is checked
// (its model list and a test call) before it replaces the saved one, so a working login never gives way to one that can't answer.
import type { Signin, SigninResult } from "../../../kernel/src/gateway/providers.ts";
import { createAdapter } from "./adapter.ts";
import { CLIENT_ID, ISSUER, TOKENS, read, tokenSet, usable, write, type Opts, type Store, type TokenSet } from "./tokens.ts";

const DEVICE_MS = 15 * 60_000; // Codex CLI's limit on a device code
/**
 * What the owner does when device-code sign-in is off. No deep link: the settings URL was a guess nobody could verify through
 * Cloudflare, and on a Business workspace the toggle is a workspace admin's, not the member's. The path is named instead.
 */
export const DEVICE_HELP = { label: "Turn on device code sign-in", hint: "Turn on device code sign-in in ChatGPT's settings (Settings → Security); on a Business workspace, ask an admin to grant Workspace permissions." };
/** A link that exists: OpenAI's Codex auth page documents device-code sign-in and where it is enabled (personal settings or workspace permissions). */
export const CODEX_AUTH_DOC = { label: DEVICE_HELP.label, href: "https://developers.openai.com/codex/auth" };

export function createSignin(s: Store, o: Opts = {}): Signin {
  const issuer = o.issuer ?? ISSUER;
  const f = o.fetch ?? fetch;
  // The device sign-in each account has running (a new begin replaces it); `next`: when the vendor may be asked again.
  const pending = new Map<string, { id: string; code: string; interval: number; next: number; until: number }>();
  // Moves on with each sign-in that reached its check, so only the newest one saves (an older check that finishes last doesn't).
  const generation = [0];
  const post = (path: string, body: Record<string, string>, form = false) => f(`${issuer}${path}`, {
    method: "POST",
    headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", accept: "application/json" },
    body: form ? new URLSearchParams(body) : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  /**
   * A login that lists the account's models and answers a test call with the suggested default; else why not. A new login (`t`)
   * is checked in memory and saved only then; the saved one (no `t`, Retry) is checked through the vault itself, so a refresh it
   * runs is saved where every caller reads it.
   */
  async function check(t?: TokenSet, current: () => boolean = () => true): Promise<SigninResult> {
    const mem: Store = t ? { ...s, secret: (n) => (n === TOKENS ? JSON.stringify(t) : s.secret(n)), saveSecret: (n, v) => { if (n !== TOKENS) s.saveSecret(n, v); else t = JSON.parse(v) as TokenSet; } } : s;
    const a = createAdapter(mem, o);
    const list = await a.catalog();
    if (!list.length) return { ok: false, why: "ChatGPT signed in, but its model list came back empty. This plan may not include Codex: check it in ChatGPT, then start again." };
    const probe = await a.probe(a.suggest(list).default.model);
    if (probe !== true) return { ok: false, why: probe.kind === "quota" ? "Your ChatGPT plan's Codex limit is reached. Try again once it resets." : `ChatGPT signed in but didn't answer a test call: ${probe.message}` };
    if (!t) return { ok: true, account: read(s)?.account_id ?? "" };
    if (!current()) return { ok: false, why: "A newer sign-in started meanwhile: finish that one." };
    write(s, t); // only now: the saved login stays until this one works
    s.log("chatgpt signed in", { plan: t.plan ?? "unknown" });
    return { ok: true, account: t.account_id };
  }
  return {
    id: "chatgpt",
    label: "ChatGPT",
    blurb: "Sign in with the plan you already pay for (Plus, Pro or Business). Agents use its models, within your plan's Codex limits.",
    privacy: {
      text: "Your prompts, code, tool results and screenshots go to OpenAI under its consumer terms, and count against your plan's Codex limits.",
      links: [{ label: "How to turn off training", href: "https://help.openai.com/en/articles/7730893-data-controls-faq" }],
    },
    async begin(account) {
      const r = await post("/api/accounts/deviceauth/usercode", { client_id: CLIENT_ID }).catch((e: Error) => { throw new Error(`OpenAI couldn't be reached (${e.message}). Try again.`); });
      if (r.status === 404) throw new Error(`device code sign-in is off for ChatGPT. ${DEVICE_HELP.hint}`);
      if (r.status === 429) throw new Error("OpenAI is rate-limiting sign-ins. Try again in a minute.");
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      const code = String(j.user_code ?? j.usercode ?? ""), id = String(j.device_auth_id ?? "");
      if (!r.ok || !code || !id) throw new Error(`OpenAI answered ${r.status}. Try again.`);
      const every = Number.parseInt(String(j.interval ?? "5"), 10);
      const interval = Math.max(3, Number.isFinite(every) ? every : 5) * 1000; // Hermes: at least 3 s
      const until = Date.now() + DEVICE_MS;
      pending.set(account, { id, code, interval, next: 0, until });
      return { url: `${issuer}/codex/device`, paste: null, device: { code, expiresAt: until } };
    },
    async poll(account, shown) {
      const p = pending.get(account);
      if (p && p.code !== shown) return { ok: false, why: "A newer sign-in replaced this one. Start again here, or finish the other one." };
      if (!p || Date.now() > p.until) { pending.delete(account); return { ok: false, why: "The code expired before it was approved. Start again for a new one." }; }
      if (Date.now() < p.next) return "pending"; // the vendor's interval, whatever the page's refresh
      p.next = Date.now() + p.interval;
      const r = await post("/api/accounts/deviceauth/token", { device_auth_id: p.id, user_code: p.code }).catch((e: Error) => { s.log("chatgpt device poll failed", { err: String(e.message).slice(0, 200) }); return undefined; });
      if (r && r.status !== (p as { last?: number }).last) { (p as { last?: number }).last = r.status; s.log("chatgpt device poll", { status: r.status }); }
      // ignore: the body is only being freed
      if (!r || r.status === 403 || r.status === 404 || r.status === 429 || r.status >= 500) { await r?.body?.cancel().catch(() => {}); return "pending"; } // not approved yet, or a passing fault
      if (!r.ok) { pending.delete(account); return { ok: false, why: `OpenAI refused the sign-in (${r.status}). Device code sign-in may be off for your account. ${DEVICE_HELP.hint}`, link: CODEX_AUTH_DOC }; }
      const c = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (pending.get(account) !== p) return { ok: false, why: "A newer sign-in replaced this one." }; // this answer is the old one's
      pending.delete(account);
      const gen = ++generation[0]!;
      if (typeof c.authorization_code !== "string" || typeof c.code_verifier !== "string") return { ok: false, why: "OpenAI's answer was incomplete. Start again." };
      // The exchange (Codex server.rs exchange_code_for_tokens; Hermes _codex_exchange_authorization_code).
      // ignore: a failed token exchange reads as not yet authorised
      const x = await post("/oauth/token", { grant_type: "authorization_code", code: c.authorization_code, redirect_uri: `${issuer}/deviceauth/callback`, client_id: CLIENT_ID, code_verifier: c.code_verifier }, true).catch(() => undefined);
      const t = x?.ok ? tokenSet((await x.json().catch(() => ({}))) as Record<string, unknown>, s.now()) : undefined;
      if (!t) return { ok: false, why: x ? `OpenAI didn't accept the sign-in (${x.status}). Start again.` : "OpenAI couldn't be reached. Start again." };
      return check(t, () => generation[0] === gen && !pending.has(account));
    },
    async finish(_account, pasted) {
      // Nothing pasted (Retry): check the saved login again (a plan limit that has reset).
      if (pasted) return { ok: false, why: "ChatGPT signs in with a code: start again." };
      const t = read(s);
      return usable(t) ? check() : { ok: false, why: "Sign in to ChatGPT again." };
    },
    signedIn: () => usable(read(s)),
  };
}
