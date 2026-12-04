import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { canSaveState, saveState, type StateOptions } from "@aidenhq/sdk/state-secrets";
import { type CredentialsFile, readCredentials } from "./accounts.js";
import { SCOPES } from "./google.js";
import { enableRedo, explainApi, explainGoogle, apiNotEnabled, redoFor, type Redo } from "./google-errors.js";

/** Connect or reconnect a Google account from the board. Same flow as src/auth.ts (PKCE, SCOPES, the client on file), except the board receives Google's redirect at its loopback address (a Desktop client) and hands the code back here. Only this service sees the refresh token. */
export class Reconnect {
  private readonly pending = new Map<string, { verifier: string; redirectUri: string; account?: string; expires: number }>();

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
    if (!creds.client_id) throw new ReconnectError("no Google client yet (paste one at #/setup/google on the board, or run scripts/google-auth.sh once)");
    if (account && !creds.accounts?.[account]) throw new ReconnectError(`${account} isn't a connected account`);
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/[\w/-]*$/.test(redirectUri)) throw new ReconnectError("redirect must be a loopback address");
    const now = Date.now();
    for (const [k, p] of this.pending) if (p.expires < now) this.pending.delete(k);
    const verifier = randomBytes(48).toString("base64url");
    const state = randomBytes(24).toString("base64url");
    this.pending.set(state, { verifier, redirectUri, account, expires: now + this.ttlMs });
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: creds.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPES.join(" "),
      access_type: "offline",
      prompt: "consent",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      ...(account ? { login_hint: account } : {}),
    }).toString();
    return { url: url.toString() };
  }

  /** Stores the new refresh token for the account the flow started for, or a new one (the first connected becomes the primary). */
  async finish(state: string, code: string, error?: string): Promise<{ email: string }> {
    const p = this.pending.get(state);
    this.pending.delete(state);
    // Google sent the browser back with an error (the person refused, or the project doesn't allow them): say why in words.
    if (error) throw new ReconnectError(explainGoogle(error), redoFor(error, this.clientId()));
    if (!p || p.expires < Date.now()) throw new ReconnectError("this sign-in link expired or was already used; start again from the board");
    const creds = this.creds();
    const body = new URLSearchParams({ code, client_id: creds.client_id!, code_verifier: p.verifier, grant_type: "authorization_code", redirect_uri: p.redirectUri });
    if (creds.client_secret) body.set("client_secret", creds.client_secret);
    const res = await this.fetchImpl("https://oauth2.googleapis.com/token", { method: "POST", body, signal: AbortSignal.timeout(15_000) });
    const tokens = (await res.json()) as { refresh_token?: string; access_token?: string; scope?: string; error?: string; error_description?: string };
    if (!res.ok || !tokens.refresh_token || !tokens.access_token) {
      const code = tokens.error ?? String(res.status);
      throw new ReconnectError(explainGoogle(code, tokens.error_description), redoFor(code, creds.client_id));
    }
    // Saved as granted: Google adds scopes the client already holds and the owner may untick one; a write checks its own scope (MultiWorkspace.write).
    const granted = (tokens.scope ?? "").split(" ").filter(Boolean);
    const email = await this.emailFor(tokens.access_token, creds.client_id);
    // The chooser can sign in as someone else; that must not replace (or add) a different account.
    if (p.account && email.toLowerCase() !== p.account.toLowerCase()) throw new ReconnectError(`you signed in as ${email}, not ${p.account}; nothing changed`);
    const name = p.account ?? email;
    await this.merge(name, creds.client_id!, creds.client_secret, tokens.refresh_token!, granted);
    return { email: name };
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

  private merge(name: string, clientId: string, clientSecret: string | undefined, refreshToken: string, scopes: string[]): Promise<void> {
    return this.edit((latest) => {
      latest.accounts = { ...(latest.accounts ?? {}), [name]: { ...(latest.accounts?.[name] ?? {}), client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, scopes } };
      if (!latest.primary || !latest.accounts[latest.primary]) latest.primary = name;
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

export class ReconnectError extends Error {
  constructor(message: string, readonly redo?: Redo) {
    super(message);
  }
}
