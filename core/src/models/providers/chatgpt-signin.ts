// ChatGPT's plan sign-in: Codex's device-code flow. A new login is checked with a real call before it replaces the saved one.
import { z } from "zod";
import { refuse, type Refusal, type WorkspaceId } from "../../kinds/index.ts";
import { reportCheck, probe, type Connected, type ConnectStart, type ProviderSigninDeps, type Tested } from "../check.ts";
import { createChatGPT } from "./chatgpt.ts";
import { CLIENT_ID, TOKENS, TokenSet, read, tokenSet, usable } from "./chatgpt-tokens.ts";
import type { ModelErrorKind, SaveSecretPort } from "../types.ts";

const ISSUER = "https://auth.openai.com";
const DEVICE_MS = 15 * 60_000;
const DEVICE_HELP = "Turn on device code sign-in in ChatGPT's settings (Settings → Security); on a Business workspace, ask an admin to grant Workspace permissions.";
const Usercode = z.looseObject({ user_code: z.string().optional(), usercode: z.string().optional(), device_auth_id: z.string().optional(), interval: z.union([z.string(), z.number()]).optional() });
const Approved = z.looseObject({ authorization_code: z.string(), code_verifier: z.string() });

export function chatgptSignin(d: ProviderSigninDeps) {
  const issuer = d.issuer ?? ISSUER;
  const f = d.fetch ?? fetch;

  const pending = new Map<WorkspaceId, { id: string; code: string; interval: number; next: number; expiresAt: number }>();
  const post = (path: string, body: Record<string, string>, form = false) =>
    f(`${issuer}${path}`, {
      method: "POST",
      headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", accept: "application/json" },
      body: form ? new URLSearchParams(body) : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  // Moves on with each sign-in that reached its check, so only the newest one saves.
  let generation = 0;

  // A login that lists the account's models and answers a test call. A new login is checked in memory and saved only then;
  // the saved one is checked through the vault, so a refresh it runs is saved where every caller reads it.
  async function chatgptCheck(ws: WorkspaceId, fresh: TokenSet | undefined, current: () => boolean): Promise<Connected | Refusal> {
    // A saved login's check says nothing of a sign-in finished while it ran.
    const began = fresh ? {} : { observedAt: d.now() };
    let held = fresh;
    const store: SaveSecretPort = held
      ? { secret: (n) => (n === TOKENS ? JSON.stringify(held) : d.credentials.secret(n)), saveSecret: async (n, v) => { if (n === TOKENS) held = TokenSet.parse(JSON.parse(v)); else await d.credentials.saveSecret(n, v); } }
      : d.credentials;
    const p = createChatGPT({ store, log: d.log, now: d.now, ...(d.fetch ? { fetch: d.fetch } : {}), ...(d.issuer ? { issuer: d.issuer } : {}), ...(d.apiBase ? { apiBase: d.apiBase } : {}) });
    const ids = await p.prices().catch((e: unknown) => e);
    if (!Array.isArray(ids) || !ids.length) {
      const why = ids instanceof Error ? ids.message : "its model list came back empty";
      // A saved login whose refresh ended is signed out, not failing.
      const ended = !fresh && !usable(read(d.credentials));
      return failed(ws, fresh, began, ended ? "auth" : "transient", ended ? "The ChatGPT sign-in ended: sign in again." : `ChatGPT signed in, but ${why}. This plan may not include Codex: check it in ChatGPT, then start again.`);
    }
    const r = await probe(p, p.picks().default.model);
    if (r !== true) return failed(ws, fresh, began, r.kind, r.kind === "quota" ? "Your ChatGPT plan's Codex limit is reached. Try again once it resets." : `ChatGPT signed in but didn't answer a test call: ${r.message}`);
    const t = held ?? read(d.credentials);
    if (!t) return refuse("signin_failed", "Sign in to ChatGPT again.");
    if (fresh) {
      if (!current()) return refuse("signin_failed", "A newer sign-in started meanwhile: finish that one.");
      // Only now: the saved login stays until this one works.
      await d.credentials.saveSecret(TOKENS, JSON.stringify(t));
      d.log("chatgpt signed in", { plan: t.plan ?? "unknown" });
    }
    const account = t.email ?? t.account_id;
    await reportCheck(d, ws, "chatgpt", { account }, fresh ? { signin: {} } : began);
    return { state: "connected", account };
  }
  // A saved login that fails reports the connection; a new one that fails leaves the saved login and its status alone.
  async function failed(ws: WorkspaceId, fresh: TokenSet | undefined, began: { observedAt?: number }, kind: ModelErrorKind, why: string): Promise<Refusal> {
    if (!fresh) await reportCheck(d, ws, "chatgpt", { kind, message: why }, began);
    return refuse("signin_failed", why);
  }

  async function chatgptConnect(ws: WorkspaceId): Promise<ConnectStart | Refusal> {
    const r = await post("/api/accounts/deviceauth/usercode", { client_id: CLIENT_ID }).catch((e: unknown) => e);
    if (!(r instanceof Response)) return refuse("unreachable", `OpenAI couldn't be reached (${r instanceof Error ? r.message : "no answer"}). Try again.`);
    if (r.status === 404) return refuse("device_off", `Device code sign-in is off for ChatGPT. ${DEVICE_HELP}`);
    if (r.status === 429) return refuse("rate_limited", "OpenAI is rate-limiting sign-ins. Try again in a minute.");
    const j = Usercode.safeParse(await r.json().catch(() => ({})));
    const code = j.success ? (j.data.user_code ?? j.data.usercode ?? "") : "";
    const id = j.success ? (j.data.device_auth_id ?? "") : "";
    if (!r.ok || !code || !id) return refuse("signin_failed", `OpenAI answered ${r.status}. Try again.`);
    const every = Number.parseInt(String(j.success ? (j.data.interval ?? "5") : "5"), 10);
    // At least 3 s between polls, as Hermes does.
    const interval = Math.max(3, Number.isFinite(every) ? every : 5) * 1000;
    const expiresAt = d.now() + DEVICE_MS;
    pending.set(ws, { id, code, interval, next: 0, expiresAt });
    return { device: { code, verifyUrl: `${issuer}/codex/device`, expiresAt } };
  }

  async function chatgptTest(ws: WorkspaceId): Promise<Tested | Refusal> {
    const p = pending.get(ws);
    if (!p) {
      // A saved login that was revoked or removed reads as signed out.
      if (!usable(read(d.credentials))) {
        await d.report(ws, "chatgpt", { status: "needs_connect" });
        return refuse("not_connected", "Sign in to ChatGPT first.");
      }
      const r = await chatgptCheck(ws, undefined, () => true);
      return "kind" in r ? r : { state: "connected", account: r.account };
    }
    if (d.now() > p.expiresAt) {
      pending.delete(ws);
      return refuse("signin_failed", "The code expired before it was approved. Start again for a new one.");
    }
    // The vendor's interval, however often the page asks.
    if (d.now() < p.next) return { state: "pending" };
    p.next = d.now() + p.interval;
    const r = await post("/api/accounts/deviceauth/token", { device_auth_id: p.id, user_code: p.code }).catch(() => undefined);
    // Not approved yet, or a passing fault.
    if (!r || r.status === 403 || r.status === 404 || r.status === 429 || r.status >= 500) {
      await r?.body?.cancel().catch(() => undefined);
      return { state: "pending" };
    }
    if (!r.ok) {
      // Only this attempt's own: a newer start's pending entry is not ended by an old poll's answer.
      if (pending.get(ws) === p) pending.delete(ws);
      return refuse("signin_failed", `OpenAI refused the sign-in (${r.status}). Device code sign-in may be off for your account. ${DEVICE_HELP}`);
    }
    const c = Approved.safeParse(await r.json().catch(() => ({})));
    // A newer start replaced this one while its answer was in flight.
    if (pending.get(ws) !== p) return refuse("signin_failed", "A newer sign-in replaced this one.");
    pending.delete(ws);
    const gen = ++generation;
    if (!c.success) return refuse("signin_failed", "OpenAI's answer was incomplete. Start again.");
    const x = await post("/oauth/token", { grant_type: "authorization_code", code: c.data.authorization_code, redirect_uri: `${issuer}/deviceauth/callback`, client_id: CLIENT_ID, code_verifier: c.data.code_verifier }, true).catch(() => undefined);
    const t = x?.ok ? tokenSet(await x.json().catch(() => ({})), d.now()) : undefined;
    if (!t) return refuse("signin_failed", x ? `OpenAI didn't accept the sign-in (${x.status}). Start again.` : "OpenAI couldn't be reached. Start again.");
    const out = await chatgptCheck(ws, t, () => generation === gen && !pending.has(ws));
    return "kind" in out ? out : { state: "connected", account: out.account };
  }


  return {
    connect: chatgptConnect,
    test: chatgptTest,
    async disconnect(ws: WorkspaceId) {
      pending.delete(ws);
      // A check of an approved sign-in still in flight can no longer save it.
      generation++;
      await d.credentials.saveSecret(TOKENS, "");
    },
  };
}
