import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Log, SaveSecretPort } from "../types.ts";
import { errText, reportRefresh } from "../../kinds/index.ts";
import { RefreshRefusal } from "../../kinds/telemetry.ts";

export const TOKENS = "chatgpt_tokens";
const ISSUER = "https://auth.openai.com";
/** Codex CLI's public OAuth client, as Hermes Agent and OpenClaw sign in. */
export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export const TokenSet = z.object({
  client_id: z.string(),
  access_token: z.string(),
  refresh_token: z.string(),
  id_token: z.string(),
  expires_at: z.number(),
  account_id: z.string(),
  user: z.string(),
  email: z.string().optional(),
  plan: z.string().optional(),
  saved_at: z.string(),
  /** The login this set belongs to: new on each sign-in, kept across a refresh (the same login). */
  generation: z.string().optional(),
  revoked: z.boolean().optional(),
});
export type TokenSet = z.infer<typeof TokenSet>;

export type TokenPorts = {
  store: SaveSecretPort;
  log: Log;
  now(): number;
  fetch?: typeof fetch;
  issuer?: string;
  /** An update not opened yet: a rollback restores the refresh token this would spend, so nothing is refreshed until it opens. */
  held?(): boolean;
};

export function read(s: SaveSecretPort): TokenSet | undefined {
  const raw = s.secret(TOKENS);
  if (!raw) return undefined;
  try {
    const t = TokenSet.safeParse(JSON.parse(raw));
    return t.success ? t.data : undefined;
  } catch {
    return undefined;
  }
}
const write = async (s: SaveSecretPort, t: TokenSet) => s.saveSecret(TOKENS, JSON.stringify(t));

/** A login of this client that hasn't ended; one from another client means signing in again. */
export const usable = (t: TokenSet | undefined): t is TokenSet => Boolean(t && !t.revoked && t.refresh_token && t.client_id === CLIENT_ID && t.account_id);

const Claims = z.record(z.string(), z.unknown());
const AuthClaim = z.looseObject({
  chatgpt_account_id: z.string().optional(),
  chatgpt_plan_type: z.string().optional(),
  chatgpt_data_residency: z.string().optional(),
  chatgpt_compute_residency: z.string().optional(),
});
/** The JWT's payload, unverified: it came straight from the token endpoint over TLS. */
function claims(jwt: string): Record<string, unknown> {
  try {
    const c = Claims.safeParse(JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")));
    return c.success ? c.data : {};
  } catch {
    return {};
  }
}
const authOf = (jwt: string) => {
  const a = AuthClaim.safeParse(claims(jwt)["https://api.openai.com/auth"]);
  return a.success ? a.data : {};
};
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The workspace headers the Codex backend derives from the access token. */
export function accountHeaders(t: Pick<TokenSet, "access_token" | "account_id">): Record<string, string> {
  const a = authOf(t.access_token);
  const h: Record<string, string> = { "ChatGPT-Account-ID": t.account_id };
  // A residency-enforced workspace answers 401 "Workspace is not authorized in this region" without it.
  const r = a.chatgpt_data_residency ?? a.chatgpt_compute_residency;
  if (r?.trim()) h["x-openai-internal-codex-residency"] = r.trim();
  return h;
}

const TokenAnswer = z.looseObject({
  access_token: z.string().optional(),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  expires_in: z.number().optional(),
});

/** A token endpoint answer as a set; `prior`'s refresh and id tokens stay when the answer carries none. */
export function tokenSet(raw: unknown, now: number, prior?: TokenSet): TokenSet | undefined {
  const j = TokenAnswer.safeParse(raw);
  if (!j.success || !j.data.access_token) return undefined;
  const access = j.data.access_token;
  const refresh = j.data.refresh_token || prior?.refresh_token;
  const id = j.data.id_token || prior?.id_token || "";
  if (!refresh) return undefined;
  const a = authOf(access);
  const ia = authOf(id);
  const account = a.chatgpt_account_id ?? ia.chatgpt_account_id ?? prior?.account_id ?? "";
  if (!account) return undefined;
  const exp = Number(claims(access)["exp"]);
  const email = str(claims(id)["email"]) ?? prior?.email;
  const plan = (ia.chatgpt_plan_type ?? a.chatgpt_plan_type)?.toLowerCase() ?? prior?.plan;
  const generation = prior ? prior.generation : randomUUID();
  return {
    client_id: CLIENT_ID,
    access_token: access,
    refresh_token: refresh,
    id_token: id,
    expires_at: Number.isFinite(exp) && exp > 0 ? exp * 1000 : now + (j.data.expires_in ?? 3600) * 1000,
    account_id: account,
    user: str(claims(access)["sub"]) ?? str(claims(id)["sub"]) ?? prior?.user ?? "",
    saved_at: new Date(now).toISOString(),
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(generation ? { generation } : {}),
  };
}

const TERMINAL = new Set(["invalid_grant", "invalid_token", "invalid_request", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"]);
export class AccountChanged extends Error {}
export class RefreshError extends Error {
  readonly terminal: boolean;
  constructor(terminal: boolean, message: string) {
    super(message);
    this.terminal = terminal;
  }
}
const RefreshFailure = z.looseObject({ error: z.union([z.string(), z.looseObject({ code: z.string().optional(), type: z.string().optional() })]).optional() });

const member = (t: Pick<TokenSet, "user" | "access_token">) => t.user || (str(claims(t.access_token)["sub"]) ?? "");
/** The same workspace and the same member: a set from anyone else must never carry this login's requests. */
export const same = (a: TokenSet, b: TokenSet) => a.account_id === b.account_id && member(a) === member(b);

// In-flight refreshes by stale token, for every provider in the process: a sign-in check and an agent's call each build
// their own provider over the same saved login.
const running = new Map<string, Promise<TokenSet>>();
/** One refresh per stale token: refresh tokens are single-use, and a second refresh with the old one revokes the login. */
export function createRefresher(o: TokenPorts): (stale: string) => Promise<TokenSet> {
  const go = async (stale: string): Promise<TokenSet> => {
    const t = read(o.store);
    if (!usable(t)) throw new RefreshError(true, "not signed in to ChatGPT");
    if (t.access_token !== stale) return t;
    if (o.held?.()) throw new RefreshError(false, "the ChatGPT sign-in is renewed once the update opens");
    const r = await (o.fetch ?? fetch)(`${o.issuer ?? ISSUER}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLIENT_ID }),
      signal: AbortSignal.timeout(30_000),
    }).catch((e: unknown) => {
      reportRefresh("chatgpt", "no_answer");
      throw new RefreshError(false, `OpenAI unreachable (${errText(e)})`);
    });
    const j: unknown = await r.json().catch(() => ({}));
    // A sign-in completed while this ran replaced the login: its tokens stand, this answer (for the old one) is dropped.
    const now = read(o.store);
    if (now?.access_token !== t.access_token) {
      if (!usable(now)) throw new RefreshError(true, "the ChatGPT login was removed");
      return now;
    }
    // The token endpoint's rate limit: the refresh token is still good.
    if (r.status === 429) {
      reportRefresh("chatgpt", "no_answer");
      throw new RefreshError(false, "OpenAI is rate-limiting token refreshes");
    }
    const next = r.ok ? tokenSet(j, o.now(), t) : undefined;
    if (!next) {
      const f = RefreshFailure.safeParse(j);
      const e = f.success ? f.data.error : undefined;
      const said = typeof e === "string" ? e : (e?.code ?? e?.type ?? "");
      // Only a known code is repeated: the endpoint's free text could echo a credential.
      const code = TERMINAL.has(said) ? said : "";
      // A 401 or 403 that names no error is not the endpoint's word on this login (a proxy, a firewall page).
      if (code || (said && (r.status === 401 || r.status === 403))) {
        await write(o.store, { ...t, revoked: true, access_token: "", refresh_token: "" });
        reportRefresh("chatgpt", { refused: RefreshRefusal.safeParse(code).data ?? "other" });
        o.log("chatgpt login ended", { code: code || r.status });
        throw new RefreshError(true, `the ChatGPT login ended (${code || r.status})`);
      }
      reportRefresh("chatgpt", "no_answer");
      throw new RefreshError(false, `the token refresh answered ${r.status}`);
    }
    // The new token must name its own workspace and member, and they must be this login's; otherwise nothing is saved.
    const own = authOf(next.access_token).chatgpt_account_id;
    const sub = str(claims(next.access_token)["sub"]);
    if (!own || !sub || own !== t.account_id || !same(next, t)) throw new AccountChanged("the ChatGPT refresh answered for another account");
    await write(o.store, next);
    reportRefresh("chatgpt", { ok: true });
    return next;
  };
  return (stale) => {
    const had = running.get(stale);
    if (had) return had;
    const p = go(stale).finally(() => running.delete(stale));
    running.set(stale, p);
    return p;
  };
}
