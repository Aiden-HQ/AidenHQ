import { randomUUID } from "node:crypto";
import { explainGoogle } from "./google-errors.js";

/**
 * The scopes requested at consent: calendar events and Gmail (`gmail.modify` covers reading, drafts, sending, labels), Drive read (also covers sheets_read), Docs/Sheets/Slides write (`drive.file`
 * places a new file in a folder), and calendar free/busy for find_times. src/auth.ts keeps a copy (a test checks they match). An account signed in before free/busy keeps working:
 * find_times answers `attendee_freebusy: "not_granted"` and the board asks for one reconnect (MultiWorkspace.authStatus `missing`).
 */
export const SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/calendar.events.freebusy",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/presentations",
  "https://www.googleapis.com/auth/drive.file",
  // Gmail's permanent delete (messages.delete) needs it; gmail.modify cannot delete for good. Asked at consent, but out of WRITE_SCOPE so an
  // account connected before it keeps working and only a permanent delete asks for the reconnect.
  "https://mail.google.com/",
];
export const FREEBUSY = "calendar.events.freebusy";
/** Gmail full access. Its URI has no `/auth/` path, so `granted` compares it whole rather than under the auth prefix. */
export const MAIL_FULL = "mail.google.com";
export const WRITE_SCOPE = { calendar: "calendar.events", gmail: "gmail.modify", files: "drive.file", docs: "documents", sheets: "spreadsheets", slides: "presentations" } as const;

export interface StoredCredentials {
  client_id: string;
  client_secret?: string;
  refresh_token: string;
  scopes?: string[];
}

/** A Google API answer that was not a success, with its HTTP status (409 on an id already taken, 412 on a changed ETag). */
export class GoogleApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** A sign-in failure. `expired`: Google refused the sign-in itself (a dead refresh token, a rejected access token), which only
 * the owner's reconnect fixes; otherwise it may pass on its own. */
export class GoogleAuthError extends Error {
  account?: string;
  constructor(message: string, readonly expired = false) {
    super(message);
  }
}

/** "expired": Google refused the refresh token (invalid_grant: past the OAuth app's 7-day Testing limit, or revoked), only re-consent helps. "error": Google couldn't be reached or answered oddly; may pass on its own. */
export interface AuthStatus {
  state: "unknown" | "ok" | "expired" | "error";
  since: string;
  checkedAt?: string;
  detail?: string;
}

const DEAD_GRANT = new Set(["invalid_grant", "unauthorized_client", "invalid_client"]);

export class GoogleClient {
  private accessToken?: { value: string; expiresAt: number };
  private auth: AuthStatus = { state: "unknown", since: new Date().toISOString() };

  constructor(
    private readonly creds: StoredCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async token(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt - 60_000 > Date.now()) return this.accessToken.value;
    const body = new URLSearchParams({ client_id: this.creds.client_id, refresh_token: this.creds.refresh_token, grant_type: "refresh_token" });
    if (this.creds.client_secret) body.set("client_secret", this.creds.client_secret);
    let res: Response;
    let json: { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    try {
      res = await this.fetchImpl("https://oauth2.googleapis.com/token", { method: "POST", body, signal: AbortSignal.timeout(15_000) });
      json = (await res.json()) as typeof json;
    } catch (err) {
      this.record("error", `token refresh failed: ${(err as Error).message}`);
      throw err;
    }
    if (!res.ok || !json.access_token) {
      const dead = json.error && DEAD_GRANT.has(json.error);
      const detail = `token refresh failed: ${json.error ?? res.status} ${json.error_description ?? ""}`.trim() + (dead ? `. ${explainGoogle(json.error)}` : "");
      this.record(dead ? "expired" : "error", detail);
      throw new GoogleAuthError(detail, Boolean(dead));
    }
    this.record("ok");
    this.accessToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
    return this.accessToken.value;
  }

  private record(state: AuthStatus["state"], detail?: string) {
    const now = new Date().toISOString();
    this.auth = { state, since: state === this.auth.state ? this.auth.since : now, checkedAt: now, ...(detail ? { detail: detail.slice(0, 700) } : {}) };
  }

  authStatus(): AuthStatus {
    return { ...this.auth };
  }

  async checkAuth(): Promise<AuthStatus> {
    this.accessToken = undefined;
    // ignore: a failed token refresh is seen by the call that needs it
    await this.token().catch(() => {});
    return this.authStatus();
  }

  get<T>(url: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
    return this.request<T>("GET", url, params);
  }

  async request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, params: Record<string, string | number | boolean | undefined> = {}, body?: unknown, ifMatch?: string): Promise<T> {
    return this.send<T>(method, url, params, body !== undefined ? { "content-type": "application/json" } : {}, body !== undefined ? JSON.stringify(body) : undefined, ifMatch);
  }

  upload<T>(url: string, params: Record<string, string | number | boolean | undefined>, metadata: unknown, media: string, mediaType: string): Promise<T> {
    return this.uploadBytes<T>(url, params, metadata, Buffer.from(media, "utf8"), mediaType, "utf8");
  }

  /** A multipart/related upload of raw bytes: no charset on the media part (it would corrupt binary), parts joined by exact CRLFs. */
  uploadBytes<T>(url: string, params: Record<string, string | number | boolean | undefined>, metadata: unknown, media: Uint8Array, mediaType: string, charset?: string): Promise<T> {
    const boundary = `aidenhq-${randomUUID()}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mediaType}${charset ? `; charset=${charset}` : ""}\r\n\r\n`, "utf8"),
      Buffer.from(media),
      Buffer.from(`\r\n--${boundary}--`, "utf8"),
    ]);
    return this.send<T>("POST", url, params, { "content-type": `multipart/related; boundary=${boundary}` }, body);
  }

  private async send<T>(method: string, url: string, params: Record<string, string | number | boolean | undefined>, headers: Record<string, string>, body?: string | Uint8Array, ifMatch?: string): Promise<T> {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, String(v));
    const res = await this.fetchImpl(u, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, ...headers, ...(ifMatch ? { "if-match": ifMatch } : {}) },
      ...(body !== undefined ? { body: typeof body === "string" ? body : new Uint8Array(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 401 || res.status === 403) {
      const text = await res.text();
      throw new GoogleAuthError(`Google API ${res.status}: ${text.slice(0, 300)}`, res.status === 401);
    }
    if (!res.ok) throw new GoogleApiError(`Google API ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async getText(url: string, params: Record<string, string> = {}, maxBytes = 2_000_000): Promise<{ text: string; truncated: boolean }> {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const res = await this.fetchImpl(u, { headers: { authorization: `Bearer ${await this.token()}` }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Google API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const truncated = buf.length > maxBytes;
    // A cut at a multibyte character is moved back to its start, so the text is an exact prefix of the file.
    let end = Math.min(buf.length, maxBytes);
    if (truncated) while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    return { text: buf.subarray(0, end).toString("utf8"), truncated };
  }
}
