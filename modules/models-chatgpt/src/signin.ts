// Sign in with ChatGPT (developers.openai.com/siwc/token-sharing-open-source/sign-in): authorization code + PKCE with a
// dynamically registered client (client_id=dynamic_agent_client; OpenAI issues the real one on the callback) and a loopback
// redirect. The server has no browser on 127.0.0.1, so the board asks the owner to paste the address the browser lands on
// (the page itself fails to load, which is fine: only its query matters); the exchange happens here. A state is random,
// belongs to the owner who began, is used once and expires after 10 minutes.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AUTH, DIRECT, HOST_ID, RESOURCE, TOKEN_URL, claims, planOf, read, usable, write, type Opts, type Store, type TokenSet } from "./tokens.ts";

/** The sign-in each provider module implements (the model step's contract; kernel/src/admin.ts). */
export interface Signin {
  id: string; label: string; blurb: string;
  privacy?: { text: string; links: { label: string; href: string }[] };
  begin(account: string, origin: string): Promise<{ url: string; paste: "address" | "code" | "key" | null }>;
  finish(account: string, pasted: string): Promise<{ ok: true; account?: string } | { ok: false; why: string }>;
  callback?(state: string, q: URLSearchParams): Promise<"ok" | "failed" | "">;
  signedIn(): boolean;
}

export const REDIRECT = "http://127.0.0.1:1455/auth/callback";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT}`;
const PENDING_MS = 600_000;
const b64url = (b: Buffer) => b.toString("base64url");

export const INELIGIBLE = "ChatGPT plan use isn't available for this account. It works with ChatGPT Go, Plus, Pro and Business plans (a Business workspace needs its admin to allow it); Enterprise and Edu workspaces aren't eligible. Choose another option, such as OpenRouter or Claude.";

export function createSignin(s: Store, o: Opts = {}): Signin {
  const pending = new Map<string, { verifier: string; nonce: string; account: string; at: number; client: string }>();
  const hostId = () => {
    let id = s.secret(HOST_ID);
    if (!id) { id = `urn:uuid:${randomUUID()}`; s.saveSecret(HOST_ID, id); }
    return id;
  };
  return {
    id: "chatgpt",
    label: "ChatGPT",
    blurb: "Use your ChatGPT plan (Go, Plus, Pro or Business). No API key; usage counts against your plan's limits.",
    privacy: {
      text: "Prompts, code, tool results and screenshots go to OpenAI under your ChatGPT account's consumer terms (no zero data retention on a plan). To keep them out of model training, turn off \"Improve the model for everyone\" in ChatGPT's Data Controls.",
      links: [{ label: "ChatGPT Data Controls", href: "https://help.openai.com/en/articles/7730893-data-controls-faq" }],
    },
    async begin(account) {
      for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k);
      const prior = read(s); // a returning sign-in reuses its issued client (and hints its account)
      const state = b64url(randomBytes(24)), nonce = b64url(randomBytes(24)), verifier = b64url(randomBytes(32));
      const client = prior?.client_id ?? "dynamic_agent_client";
      pending.set(state, { verifier, nonce, account, at: Date.now(), client });
      const q = new URLSearchParams({
        client_id: client, ...(prior ? {} : { agent_name_hint: "AidenHQ" }), ext_agent_host_id: hostId(),
        ...(prior?.id_token ? { id_token_hint: prior.id_token } : {}),
        response_type: "code", redirect_uri: REDIRECT, scope: SCOPE, resource: RESOURCE, state, nonce,
        code_challenge_method: "S256", code_challenge: b64url(createHash("sha256").update(verifier).digest()),
      });
      return { url: `${o.tokenUrl ? new URL(o.tokenUrl).origin : AUTH}/api/accounts/authorize?${q}`, paste: "address" };
    },
    async finish(account, pasted) {
      let q: URLSearchParams;
      try {
        const text = pasted.trim();
        const u = new URL(text.startsWith("?") || !text.includes("://") ? `${REDIRECT}${text.startsWith("?") ? "" : "?"}${text}` : text);
        if (u.origin !== new URL(REDIRECT).origin || u.pathname !== new URL(REDIRECT).pathname) return { ok: false, why: "That isn't the address the browser landed on. It starts with http://127.0.0.1:1455/auth/callback." };
        q = u.searchParams;
      } catch { return { ok: false, why: "That isn't a web address. Paste the whole address from the browser's address bar." }; }
      const p = pending.get(q.get("state") ?? "");
      pending.delete(q.get("state") ?? ""); // spent here whatever happens
      if (!p || p.account !== account || Date.now() - p.at > PENDING_MS) return { ok: false, why: "This sign-in has expired or isn't yours. Start again." };
      if (q.get("error")) return { ok: false, why: q.get("error") === "access_denied" ? `${INELIGIBLE} (OpenAI denied the sign-in.)` : `OpenAI refused the sign-in (${q.get("error")}). Start again.` };
      const code = q.get("code");
      if (!code) return { ok: false, why: "The address has no sign-in code. Start again." };
      const client = q.get("client_id") ?? p.client;
      if (client === "dynamic_agent_client" || (p.client !== "dynamic_agent_client" && client !== p.client)) return { ok: false, why: "OpenAI answered for a different client. Start again." };
      const r = await (o.fetch ?? fetch)(o.tokenUrl ?? TOKEN_URL, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: client, code, code_verifier: p.verifier, redirect_uri: REDIRECT, resource: RESOURCE }),
        signal: AbortSignal.timeout(30_000),
      }).catch(() => undefined);
      const j = (await r?.json().catch(() => ({}))) as Record<string, unknown> | undefined;
      if (!r || !r.ok || typeof j?.access_token !== "string" || typeof j.refresh_token !== "string" || typeof j.id_token !== "string") return { ok: false, why: r ? "OpenAI didn't accept the sign-in code. Start again." : "OpenAI couldn't be reached. Try again." };
      const scopes = String(j.scope ?? q.get("scope") ?? "").split(/[\s+]+/).filter(Boolean);
      if (!scopes.includes(DIRECT)) return { ok: false, why: INELIGIBLE };
      const c = claims(j.id_token);
      const aud = [c.aud].flat();
      if ((c.iss && c.iss !== AUTH) || !aud.includes(client) || Number(c.exp) * 1000 < s.now() || c.nonce !== p.nonce || typeof c.sub !== "string") return { ok: false, why: "OpenAI's answer didn't check out. Start again." };
      const t: TokenSet = {
        client_id: client, ext_agent_host_id: hostId(), access_token: j.access_token, refresh_token: j.refresh_token, id_token: j.id_token,
        expires_at: s.now() + (Number(j.expires_in) || 3600) * 1000, scopes, sub: c.sub,
        ...(typeof c.email === "string" ? { email: c.email } : {}), ...(planOf(j.id_token) ? { plan: planOf(j.id_token)! } : {}),
        saved_at: new Date(s.now()).toISOString(),
      };
      write(s, t);
      s.log("chatgpt signed in", { plan: t.plan ?? "unknown" });
      return { ok: true, account: t.sub };
    },
    signedIn: () => usable(read(s)),
  };
}
