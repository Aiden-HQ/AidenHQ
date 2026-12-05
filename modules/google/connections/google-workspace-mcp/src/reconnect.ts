import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { canSaveState, saveState, type StateOptions } from "@aidenhq/sdk/state-secrets";
import { signinOrigin } from "@aidenhq/sdk/vendor/signin-host";
import { isIP } from "node:net";
import { type CredentialsFile, readCredentials } from "./accounts.js";
import { SCOPES } from "./google.js";
import { enableRedo, explainApi, explainGoogle, apiNotEnabled, redoFor, type Redo } from "./google-errors.js";

/** Connect or reconnect a Google account from the board. Same flow as src/auth.ts (PKCE, SCOPES, the client on file), except the board receives Google's redirect (its own https callback for a Web client, or the loopback address for a Desktop one) and hands the code back here. Only this service sees the refresh token. */
export class Reconnect {
  private readonly pending = new Map<string, { verifier: string; redirectUri: string; account?: string; clientId: string; clientSecret?: string; expires: number }>();

  constructor(
    private readonly credsPath: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly ttlMs = 10 * 60_000,
    private readonly state?: StateOptions,
  ) {}

  private creds(): CredentialsFile {
    return readCredentials(this.credsPath);
  }

  hasClient(): boolean {
    try {
      return Boolean(this.creds().client_id);
    } catch {
      return true; // an unreadable file is its own error (the status carries it), not a missing client
    }
  }

  /** The client's ID: its leading digits are the Cloud project the redo links open. */
  clientId(): string | undefined {
    try {
      return this.creds().client_id;
    } catch {
      return undefined;
    }
  }

  start(account: string | undefined, redirectUri: string): { url: string } {
    const creds = this.creds();
    if (!creds.client_id) throw new ReconnectError("no Google client yet (paste one at #/setup/google on the board)");
    // "default" is a pre-multi-account file's lone sign-in: it signs in again as the same mailbox and is then saved under its email.
    if (account && !creds.accounts?.[account] && !(account === DEFAULT && this.legacy(creds))) throw new ReconnectError(`${account} isn't a connected account`);
    // An account reconnects with the client it signed in with, not the one pasted last.
    const own = account ? creds.accounts?.[account] : undefined;
    const clientId = own?.client_id ?? creds.client_id!;
    const clientSecret = own?.client_id ? own.client_secret : creds.client_secret;
    if (!acceptedRedirect(redirectUri)) throw new ReconnectError("redirect must be the board's own callback or a loopback address");
    const now = Date.now();
    for (const [k, p] of this.pending) if (p.expires < now) this.pending.delete(k);
    const verifier = randomBytes(48).toString("base64url");
    const state = randomBytes(24).toString("base64url");
    this.pending.set(state, { verifier, redirectUri, account, clientId, clientSecret, expires: now + this.ttlMs });
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      ...(account && account !== DEFAULT ? { login_hint: account } : {}),
    }).toString();
    return { url: url.toString() };
  }

  /** Stores the new refresh token for the account the flow started for, or a new one (the first connected becomes the primary). */
  async finish(state: string, code: string, error?: string): Promise<{ email: string; migrated?: string }> {
    const p = this.pending.get(state);
    this.pending.delete(state);
    // Google sent the browser back with an error (the person refused, or the project doesn't allow them): say why in words.
    if (error) throw new ReconnectError(explainGoogle(error), redoFor(error, p?.clientId ?? this.clientId()));
    if (!p || p.expires < Date.now()) throw new ReconnectError("this sign-in link expired or was already used; start again from the board");
    const creds = this.creds();
    const wasLookup = this.legacy(creds) ? this.legacyEmail(creds) : undefined; // alongside the exchange below, inside the board's deadline
    wasLookup?.catch(() => undefined);
    const body = new URLSearchParams({ code, client_id: p.clientId, code_verifier: p.verifier, grant_type: "authorization_code", redirect_uri: p.redirectUri });
    if (p.clientSecret) body.set("client_secret", p.clientSecret);
    const res = await this.fetchImpl("https://oauth2.googleapis.com/token", { method: "POST", body, signal: AbortSignal.timeout(15_000) });
    const tokens = (await res.json()) as { refresh_token?: string; access_token?: string; scope?: string; error?: string; error_description?: string };
    if (!res.ok || !tokens.refresh_token || !tokens.access_token) {
      const code = tokens.error ?? String(res.status);
      throw new ReconnectError(explainGoogle(code, tokens.error_description), redoFor(code, p.clientId));
    }
    // Saved as granted: Google adds scopes the client already holds and the owner may untick one; a write checks its own scope (MultiWorkspace.write).
    const granted = (tokens.scope ?? "").split(" ").filter(Boolean);
    const email = await this.emailFor(tokens.access_token, p.clientId);
    // The chooser can sign in as someone else; that must not replace (or add) a different account.
    // A legacy single sign-in is migrated under its own email by any account change, so adding another account never drops it.
    const was = (await wasLookup) ?? undefined; // undefined when its token no longer works
    if (p.account === DEFAULT) {
      if (!was) throw new ReconnectError("the saved sign-in no longer works, so its mailbox can't be confirmed; use Add a Google account to sign in again; nothing changed");
      if (email.toLowerCase() !== was.toLowerCase()) throw new ReconnectError(`you signed in as ${email}, but the saved sign-in is ${was}; nothing changed`);
    } else if (p.account && email.toLowerCase() !== p.account.toLowerCase()) throw new ReconnectError(`you signed in as ${email}, not ${p.account}; nothing changed`);
    const name = p.account && p.account !== DEFAULT ? p.account : email;
    await this.merge(name, p.clientId, p.clientSecret, tokens.refresh_token!, granted, was);
    return { email: name, ...(was ? { migrated: was } : {}) };
  }

  private legacy(creds: CredentialsFile): boolean {
    return !Object.keys(creds.accounts ?? {}).length && Boolean(creds.refresh_token);
  }

  /** The mailbox the legacy token belongs to, or null when Google refuses the token for good (any 4xx answer: revoked, or its client changed): that token is dropped. Only a failure that may pass (network, timeout, 5xx, 429) fails the sign-in, so a good token is never dropped on a hiccup. */
  private async legacyEmail(creds: CredentialsFile): Promise<string | null> {
    const again = () => new ReconnectError("couldn't check the saved Google sign-in just now; try again; nothing changed");
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: creds.refresh_token!, client_id: creds.client_id!, ...(creds.client_secret ? { client_secret: creds.client_secret } : {}) });
    let res: Response;
    try {
      res = await this.fetchImpl("https://oauth2.googleapis.com/token", { method: "POST", body, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw again();
    }
    if (res.status >= 500 || res.status === 429) throw again();
    const t = (await res.json().catch(() => ({}))) as { access_token?: string };
    if (!t.access_token) return null;
    try {
      return await this.emailFor(t.access_token);
    } catch {
      throw again();
    }
  }

  private saving: Promise<unknown> = Promise.resolve();

  /** One edit at a time, each read after the last was saved: two sign-ins landing together never drop each other's account. */
  private edit(mutate: (latest: CredentialsFile) => void): Promise<void> {
    const run = this.saving.then(async () => {
      const latest = readCredentials(this.credsPath, true); // the file may have changed while the user was at Google
      mutate(latest);
      // Saved through the kernel into the module's own secret store, which answers once it is persisted; a process with no key (dev, test) writes the file.
      const text = JSON.stringify(latest, null, 2);
      if (canSaveState(this.state)) await saveState(basename(this.credsPath), text, this.state);
      else writeFileSync(this.credsPath, text, { mode: 0o600 });
    });
    // ignore: the lock's tail ignores a failed step; its own caller gets the error
    this.saving = run.catch(() => undefined);
    return run;
  }

  private merge(name: string, clientId: string, clientSecret: string | undefined, refreshToken: string, scopes: string[], legacyEmail?: string): Promise<void> {
    return this.edit((latest) => {
      if (latest.refresh_token && !Object.keys(latest.accounts ?? {}).length && legacyEmail) {
        latest.accounts = { [legacyEmail]: { client_id: latest.client_id, client_secret: latest.client_secret, refresh_token: latest.refresh_token } };
        latest.primary = legacyEmail;
      }
      latest.accounts = { ...(latest.accounts ?? {}), [name]: { ...(latest.accounts?.[name] ?? {}), client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, scopes } };
      if (!latest.primary || !latest.accounts[latest.primary]) latest.primary = name;
      delete latest.refresh_token; // the legacy single sign-in is now an account
    });
  }

  /** The account Calendar and meeting documents use. */
  setPrimary(account: string): Promise<void> {
    return this.edit((latest) => {
      if (!latest.accounts?.[account]) throw new ReconnectError(`${account} isn't a connected account`);
      latest.primary = account;
    });
  }

  private async emailFor(accessToken: string, clientId?: string): Promise<string> {
    const r = await this.fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) });
    const j = (await r.json()) as { emailAddress?: string; error?: { message?: string } };
    if (!j.emailAddress) throw new ReconnectError(j.error ? explainApi(r.status, j) : "couldn't tell which account signed in", apiNotEnabled(j.error?.message ?? "") ? enableRedo(clientId) : undefined);
    return j.emailAddress;
  }
}

const DEFAULT = "default";

/**
 * The redirects a sign-in may start with: the loopback address a Desktop client returns to (pasted, or the board through a
 * tunnel), or the board's own https callback a Web client was registered with (`BOARD_LAN_URL` + /google/callback; on a public
 * install at an IPv4 address, the sign-in name Caddy answers, since Google refuses an IP redirect host). Anything else (another
 * host, plain http off loopback) is refused, so a code can never be exchanged against an address this service did not send.
 */
const acceptedRedirect = (redirectUri: string, board = process.env.BOARD_LAN_URL): boolean => {
  if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/[\w/-]*$/.test(redirectUri)) return true;
  if (!board || !URL.canParse(board) || !URL.canParse(redirectUri)) return false;
  // The board's own origin, and the sign-in name Caddy answers for it on a public install (signinOrigin): Google refuses an IP
  // as a redirect host, so a Web client registers that name there.
  const u = new URL(redirectUri);
  return !u.search && !u.hash && u.pathname === "/google/callback" && [new URL(board).origin, signinOrigin(board)].some((o) => u.origin === o) && !isIP(u.hostname);
};

export class ReconnectError extends Error {
  constructor(message: string, readonly redo?: Redo) {
    super(message);
  }
}
