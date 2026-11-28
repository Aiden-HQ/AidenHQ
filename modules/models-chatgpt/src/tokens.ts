// The ChatGPT sign-in's token set in the vault (`chatgpt_tokens`, one JSON file) and its one refresher. Only the kernel's
// gateway reads or refreshes it. Refresh tokens rotate (a second refresh with the old one revokes the login), so a refresh
// runs under one lock: in this process (a promise) and across processes (an exclusive lock file beside the vault). The
// rotated set is written in place (the vault writer truncates the file; a rename would leave a bind mount on the old one).
import { closeSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export const TOKENS = "chatgpt_tokens";
export const HOST_ID = "chatgpt_host_id";
export const AUTH = "https://auth.openai.com";
export const TOKEN_URL = `${AUTH}/api/accounts/oauth/token`;
export const RESOURCE = "https://api.openai.com/v1";
export const DIRECT = "chatgpt.tokens.use.direct";

export type TokenSet = {
  client_id: string;
  ext_agent_host_id: string;
  access_token: string;
  refresh_token: string;
  id_token: string;
  expires_at: number; // ms
  scopes: string[];
  sub: string;
  email?: string;
  plan?: string;
  saved_at: string;
  /** The login is unusable (revoked, or its refresh token expired): sign in again. The client id stays for that. */
  revoked?: boolean;
};

export type Store = { secret(n: string): string; saveSecret(n: string, v: string): void; env(n: string, fallback: string): string; log(m: string, f?: Record<string, unknown>): void; now(): number };
export type Opts = { fetch?: typeof fetch; tokenUrl?: string; apiBase?: string };

export const read = (s: Pick<Store, "secret">): TokenSet | undefined => {
  try { const j = JSON.parse(s.secret(TOKENS)) as TokenSet; return j && typeof j.client_id === "string" ? j : undefined; } catch { return undefined; }
};
export const write = (s: Pick<Store, "saveSecret">, t: TokenSet) => s.saveSecret(TOKENS, JSON.stringify(t));
export const usable = (t: TokenSet | undefined): t is TokenSet => Boolean(t && !t.revoked && t.refresh_token && t.scopes.includes(DIRECT));

/** The JWT's payload, unverified (it came straight from the token endpoint over TLS). */
export function claims(jwt: string): Record<string, unknown> {
  try { return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>; } catch { return {}; }
}
/** The ChatGPT plan type the ID token carries, when it does. */
export const planOf = (idToken: string): string | undefined => {
  const a = claims(idToken)["https://api.openai.com/auth"] as { chatgpt_plan_type?: unknown } | undefined;
  return typeof a?.chatgpt_plan_type === "string" ? a.chatgpt_plan_type.toLowerCase() : undefined;
};

const TERMINAL = new Set(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"]);
export class RefreshError extends Error {
  terminal: boolean;
  constructor(terminal: boolean, message: string) { super(message); this.terminal = terminal; }
}

let inProcess: Promise<TokenSet> | undefined;
const LOCK_STALE_MS = 60_000;

/** One refresh at a time; a caller whose token was already replaced (someone refreshed since it read `stale`) gets that one. */
export function refresh(s: Store, o: Opts, stale: string): Promise<TokenSet> {
  return (inProcess ??= (async () => {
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
      if (!t || t.revoked) throw new RefreshError(true, "not signed in");
      if (t.access_token !== stale) return t; // replaced while this waited
      const r = await (o.fetch ?? fetch)(o.tokenUrl ?? TOKEN_URL, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: t.client_id, refresh_token: t.refresh_token, resource: RESOURCE }),
        signal: AbortSignal.timeout(30_000),
      }).catch((e: Error) => { throw new RefreshError(false, `OpenAI unreachable (${e.message})`); });
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      // A sign-in completed while this ran replaced the login: its tokens stand, this answer (for the old one) is dropped.
      if (read(s)?.access_token !== t.access_token) return read(s) ?? t;
      if (!r.ok || typeof j.access_token !== "string") {
        const code = String(typeof j.error === "object" && j.error ? (j.error as { code?: unknown }).code : j.error ?? "");
        if (TERMINAL.has(code) || r.status === 401) {
          write(s, { ...t, revoked: true, access_token: "", refresh_token: "" });
          s.log("chatgpt login ended", { code });
          throw new RefreshError(true, `the ChatGPT login ended (${code || r.status})`);
        }
        throw new RefreshError(false, `the token refresh answered ${r.status}`);
      }
      const next: TokenSet = {
        ...t,
        access_token: j.access_token,
        refresh_token: typeof j.refresh_token === "string" && j.refresh_token ? j.refresh_token : t.refresh_token,
        id_token: typeof j.id_token === "string" && j.id_token ? j.id_token : t.id_token,
        expires_at: s.now() + (Number(j.expires_in) || 3600) * 1000,
        ...(typeof j.scope === "string" && j.scope ? { scopes: j.scope.split(/[\s+]+/).filter(Boolean) } : {}),
        saved_at: new Date(s.now()).toISOString(),
      };
      write(s, next); // before the lock goes: the next caller reads the rotated token
      return next;
    } finally {
      if (held) rmSync(lock, { force: true });
    }
  })().finally(() => { inProcess = undefined; }));
}
