import type { Logger } from "pino";
import { kernelCall } from "./kernel-client.js";

/** The setup step to redo (an id in the flow's steps) and the Cloud console page that does it. */
export interface Redo {
  step: string;
  link: string;
}

interface GoogleAccountStatus {
  email: string;
  primary: boolean;
  state: "unknown" | "ok" | "expired" | "error";
  since: string;
  detail?: string;
  /** Write scopes its sign-in lacks (connected before Google writes): one reconnect grants them. */
  missing?: string[];
}

/**
 * Google sign-in state from google-workspace-mcp, and re-consent through it. The board holds
 * only the auth token, which reads sign-in state and starts or finishes a sign-in; it never sees a
 * Google token.
 */
export class GoogleAuth {
  private cached: { at: number; accounts: GoogleAccountStatus[]; error?: string; client?: boolean; web?: boolean } | undefined;
  /** Bumped by forget(): a status read that started before it must not write its answer back after it. */
  private generation = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly log?: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await kernelCall({ url: this.baseUrl, token: this.token }, path, { method, body, ms: 20_000, fetchFn: this.fetchImpl });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; redo?: Redo };
    if (!res.ok) throw new GoogleAuthFailed(data.error ?? `google-workspace-mcp answered ${res.status}`, data.redo);
    return data;
  }

  /** Sign-in state per account, at most a minute old. Undefined when the sidecar can't be asked. */
  async status(maxAgeMs = 60_000): Promise<{ accounts: GoogleAccountStatus[]; error?: string; client?: boolean; web?: boolean } | undefined> {
    if (!this.cached || Date.now() - this.cached.at >= maxAgeMs) {
      const gen = this.generation;
      try {
        const s = await this.call<{ accounts: GoogleAccountStatus[]; error?: string; client?: boolean; web?: boolean }>("GET", "/auth/status");
        // A read that started before a sign-in finished holds the state from before it: forget() bumped the generation, so this
        // answer is dropped rather than written back over the cache the sign-in cleared.
        if (gen === this.generation) this.cached = { at: Date.now(), accounts: s.accounts ?? [], ...(s.error ? { error: s.error } : {}), ...(s.client !== undefined ? { client: s.client } : {}), ...(s.web !== undefined ? { web: s.web } : {}) };
      } catch (err) {
        this.log?.warn({ err: String((err as Error).message).slice(0, 300) }, "Google sign-in state unavailable");
        this.forget();
      }
    }
    if (!this.cached) return undefined;
    const { at: _at, ...status } = this.cached;
    return status;
  }

  /** Drop the cached state: the next read asks the service. A sign-in that just finished calls it, so the reload it fires sees the new state. */
  forget(): void {
    this.generation++;
    this.cached = undefined;
  }

  /** The sign-in tried live (the service's /auth/check: one read each of Calendar, Gmail and Drive): works, or what is wrong and the one thing to do. */
  async check(): Promise<{ ok: true; detail?: string } | { ok: false; message: string; fix?: string; redo?: Redo }> {
    try {
      return await this.call("GET", "/auth/check");
    } catch (err) {
      return { ok: false, message: `google-workspace-mcp couldn't be asked: ${String((err as Error).message).slice(0, 150)}` };
    } finally {
      this.forget();
    }
  }

  /** A consent URL: reconnecting `account`, or (none given) connecting a new one. */
  start(account: string | undefined, redirectUri: string) {
    return this.call<{ url: string }>("POST", "/auth/start", { ...(account ? { account } : {}), redirect_uri: redirectUri });
  }

  async setPrimary(account: string) {
    await this.call("POST", "/auth/primary", { account });
    this.forget();
  }

  /** Exchanges Google's code; with Google's `error` instead, the service says why in words. */
  async finish(state: string, code: string | undefined, error?: string) {
    const r = await this.call<{ email: string }>("POST", "/auth/finish", { state, ...(code ? { code } : {}), ...(error ? { error } : {}) });
    this.forget();
    return r;
  }
}

export class GoogleAuthFailed extends Error {
  constructor(message: string, readonly redo?: Redo) {
    super(message);
  }
}

/** Connect needs a loopback address: Google sends a Desktop-app sign-in back only to one. */
export function loopbackPort(host: string | undefined): number | undefined {
  const m = /^(?:localhost|127\.0\.0\.1):(\d{1,5})$/.exec(String(host ?? "").toLowerCase());
  return m ? Number(m[1]) : undefined;
}
