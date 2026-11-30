// The ChatGPT login's token set in the vault (`chatgpt_tokens`, one JSON file) and its one refresher. The login is Codex CLI's
// public OAuth client, as Hermes Agent and OpenClaw sign in (docs/design/chatgpt-codex-backend.md). Only the kernel's gateway
// reads or refreshes it. Refresh tokens rotate and are single-use (a second refresh with the old one revokes the login), so a
// refresh runs under one lock: in this process (a promise) and across processes (an exclusive lock file beside the vault). The
// rotated set is written in place (the vault writer truncates the file; a rename would leave a bind mount on the old one).
import { randomUUID } from "node:crypto";
import { closeSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export const TOKENS = "chatgpt_tokens";
export const ISSUER = "https://auth.openai.com";
/** Codex CLI's public OAuth client (codex-rs login; Hermes auth_constants.CODEX_OAUTH_CLIENT_ID). */
export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const TOKEN_URL = `${ISSUER}/oauth/token`;
export const API = "https://chatgpt.com/backend-api/codex";

export type TokenSet = {
  client_id: string;
  access_token: string;
  refresh_token: string;
  id_token: string;
  expires_at: number; // ms
  /** The ChatGPT account (workspace) the calls go to: the token's chatgpt_account_id. */
  account_id: string;
  /** The signed-in user (the token's subject): one workspace has many members. */
  user: string;
  email?: string;
  plan?: string;
  saved_at: string;
  /** The login this set belongs to: a new value on each device sign-in, kept unchanged across a refresh (a refresh is the same
   * login). Pauses are fenced by it, so one login's failure never pauses or resumes another's. A set saved before generations
   * existed has none: its pauses are unfenced, as before, until the owner signs in again. */
  generation?: string;
  /** The login is unusable (revoked, or its refresh token expired): sign in again. */
  revoked?: boolean;
};

export type Store = { secret(n: string): string; saveSecret(n: string, v: string): void; env(n: string, fallback: string): string; log(m: string, f?: Record<string, unknown>): void; now(): number };
export type Opts = { fetch?: typeof fetch; issuer?: string; apiBase?: string };

export const read = (s: Pick<Store, "secret">): TokenSet | undefined => {
  try { const j = JSON.parse(s.secret(TOKENS)) as TokenSet; return j && typeof j.client_id === "string" ? j : undefined; } catch { return undefined; }
};
export const write = (s: Pick<Store, "saveSecret">, t: TokenSet) => s.saveSecret(TOKENS, JSON.stringify(t));
/** A login of this client that hasn't ended. A login from the old "Sign in with ChatGPT" client is not: sign in again. */
export const usable = (t: TokenSet | undefined): t is TokenSet => Boolean(t && !t.revoked && t.refresh_token && t.client_id === CLIENT_ID && t.account_id);

/** The JWT's payload, unverified (it came straight from the token endpoint over TLS). */
export function claims(jwt: string): Record<string, unknown> {
  try { return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>; } catch { return {}; }
}
const auth = (jwt: string) => (claims(jwt)["https://api.openai.com/auth"] ?? {}) as { chatgpt_account_id?: unknown; chatgpt_plan_type?: unknown; chatgpt_data_residency?: unknown; chatgpt_compute_residency?: unknown };
/** The workspace headers the Codex backend derives from the access token (Hermes codex_headers.codex_account_headers). */
export function accountHeaders(t: Pick<TokenSet, "access_token" | "account_id">): Record<string, string> {
  const a = auth(t.access_token), h: Record<string, string> = { "ChatGPT-Account-ID": t.account_id };
  // A residency-enforced workspace answers 401 "Workspace is not authorized in this region" without it.
  const r = a.chatgpt_data_residency ?? a.chatgpt_compute_residency;
  if (typeof r === "string" && r.trim()) h["x-openai-internal-codex-residency"] = r.trim();
  return h;
}

/** A token endpoint's answer → the token set (`prior`: the refresh's, whose refresh and id tokens stay when none came back). */
export function tokenSet(j: Record<string, unknown>, now: number, prior?: TokenSet): TokenSet | undefined {
  if (typeof j.access_token !== "string" || !j.access_token) return undefined;
  const refresh = typeof j.refresh_token === "string" && j.refresh_token ? j.refresh_token : prior?.refresh_token;
  const id = typeof j.id_token === "string" && j.id_token ? j.id_token : prior?.id_token ?? "";
  if (!refresh) return undefined;
  const a = auth(j.access_token), ia = auth(id), exp = Number(claims(j.access_token).exp);
  const account = String(a.chatgpt_account_id ?? ia.chatgpt_account_id ?? prior?.account_id ?? "");
  if (!account) return undefined;
  const user = String(claims(j.access_token).sub ?? claims(id).sub ?? prior?.user ?? "");
  const email = claims(id).email, plan = ia.chatgpt_plan_type ?? a.chatgpt_plan_type;
  return {
    client_id: CLIENT_ID, access_token: j.access_token, refresh_token: refresh, id_token: id,
    expires_at: Number.isFinite(exp) && exp > 0 ? exp * 1000 : now + (Number(j.expires_in) || 3600) * 1000,
    account_id: account, user, ...(typeof email === "string" ? { email } : prior?.email ? { email: prior.email } : {}),
    ...(typeof plan === "string" ? { plan: plan.toLowerCase() } : prior?.plan ? { plan: prior.plan } : {}),
    saved_at: new Date(now).toISOString(),
    // A refresh (prior) is the same login, and keeps its generation exactly (a set saved before generations existed stays without
    // one: a refresh is not a new login); a fresh sign-in gets a new generation.
    ...(prior ? (prior.generation ? { generation: prior.generation } : {}) : { generation: randomUUID() }),
  };
}

const TERMINAL = new Set(["invalid_grant", "invalid_token", "invalid_request", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"]);
export class RefreshError extends Error {
  terminal: boolean;
  constructor(terminal: boolean, message: string) { super(message); this.terminal = terminal; }
}

// One refresh per credential in this process, keyed by the access token it replaces (a sign-in's check refreshes its own).
const inProcess = new Map<string, Promise<TokenSet>>();
const LOCK_STALE_MS = 60_000;

/** One refresh at a time; a caller whose token was already replaced (someone refreshed since it read `stale`) gets that one. */
export function refresh(s: Store, o: Opts, stale: string): Promise<TokenSet> {
  const running = inProcess.get(stale);
  if (running) return running;
  const p = (async () => {
    const lock = join(s.env("AIDENHQ_SECRETS_DIR", ""), "chatgpt_refresh.lock");
    const dir = Boolean(s.env("AIDENHQ_SECRETS_DIR", ""));
    let held = false;
    try {
      for (let n = 0; dir && !held; n++) {
        try { closeSync(openSync(lock, "wx")); held = true; } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          let age = 0; try { age = Date.now() - statSync(lock).mtimeMs; } catch {}
          if (age > LOCK_STALE_MS) { try { renameSync(lock, `${lock}.stale-${process.pid}`); rmSync(`${lock}.stale-${process.pid}`, { force: true }); } catch {} } // only one racer's rename finds it
          else if (n > 120) throw new RefreshError(false, "another refresh holds the lock");
          else await new Promise((r) => setTimeout(r, 500));
        }
      }
      const t = read(s);
      if (!usable(t)) throw new RefreshError(true, "not signed in");
      if (t.access_token !== stale) return t; // replaced while this waited
      // Hermes refresh_codex_oauth_pure: form grant, the client id, no resource.
      const r = await (o.fetch ?? fetch)(o.issuer ? `${o.issuer}/oauth/token` : TOKEN_URL, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLIENT_ID }),
        signal: AbortSignal.timeout(30_000),
      }).catch((e: Error) => { throw new RefreshError(false, `OpenAI unreachable (${e.message})`); });
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      // A sign-in completed while this ran replaced the login: its tokens stand, this answer (for the old one) is dropped.
      if (read(s)?.access_token !== t.access_token) return read(s) ?? t;
      // A 429 is the token endpoint's rate limit: the refresh token is still good, try later.
      if (r.status === 429) throw new RefreshError(false, "OpenAI is rate-limiting token refreshes");
      const next = r.ok ? tokenSet(j, s.now(), t) : undefined;
      if (!next) {
        const e = j.error as unknown;
        const code = String(typeof e === "object" && e ? ((e as { code?: unknown; type?: unknown }).code ?? (e as { type?: unknown }).type) : e ?? "");
        if (TERMINAL.has(code) || r.status === 401 || r.status === 403) {
          write(s, { ...t, revoked: true, access_token: "", refresh_token: "" });
          s.log("chatgpt login ended", { code: code || r.status });
          throw new RefreshError(true, `the ChatGPT login ended (${code || r.status})`);
        }
        throw new RefreshError(false, `the token refresh answered ${r.status}`);
      }
      write(s, next); // before the lock goes: the next caller reads the rotated token
      return next;
    } finally {
      if (held) rmSync(lock, { force: true });
    }
  })().finally(() => inProcess.delete(stale));
  inProcess.set(stale, p);
  return p;
}
/** The member a token set is for: its saved user, else its access token's subject. */
const member = (t: Pick<TokenSet, "user" | "access_token">) => t.user || String(claims(t.access_token).sub ?? "");
/** The same login: the workspace and its member. */
export const same = (a: Pick<TokenSet, "account_id" | "user" | "access_token">, b: Pick<TokenSet, "account_id" | "user" | "access_token">) => a.account_id === b.account_id && member(a) === member(b);
