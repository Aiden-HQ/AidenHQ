// What every plan and key sign-in shares: the call that proves a login works, the report a check's outcome becomes, and the
// ports a sign-in reads (the vault, the status writer, the claude box).
import type { ClaudeRun } from "../../launcher/protocol.ts";
import { errText, type Refusal, type WorkspaceId } from "../kinds/index.ts";
import type { Reason } from "../kinds/telemetry.ts";
import type { Store } from "../store/index.ts";
import type { BoxProcess } from "./providers/claude.ts";
import type { ModelErrorKind, Provider, ProviderId, SaveSecretPort } from "./types.ts";

/** What a sign-in answers: the sign-in a person finishes elsewhere (`url`, or a device `code`), the result of a check. */
export type ConnectStart = { url: string; paste?: "code" | "url" } | { device: { code: string; verifyUrl: string; expiresAt?: number } };
export type Tested = { state: "pending" | "connected" | "checked" | "ended"; account?: string };
/** The model providers' sign-in as the Board's connection routes call it. */
export type ProviderSignin = {
  connect(ws: WorkspaceId, id: "chatgpt" | "claude"): Promise<ConnectStart | Refusal>;
  /** Where the sign-in stands: a ChatGPT device login is polled once; Claude's pasted `code` finishes its login; otherwise the saved login is checked. */
  test(ws: WorkspaceId, id: ProviderId, code?: string): Promise<Tested | Refusal>;
  /** A provider that worked and no longer reads connected is checked again on its saved login: one refused or failed call (the vendor's
   *  own incident) never leaves every agent stopped until a person presses Test. Backs off from 1 to 30 minutes while it keeps failing. */
  recheck(ws: WorkspaceId, id: ProviderId, now: number): Promise<void>;
  disconnect(ws: WorkspaceId, id: "chatgpt" | "claude"): Promise<{ ok: true } | Refusal>;
  /** Saves a pasted key into the provider's vault secret and checks it; the key never comes back. */
  setKey(ws: WorkspaceId, id: ProviderId, key: string): Promise<Tested | Refusal>;
};

/** What a provider's status reads after a check or a disconnect: the connection-status record's own words. */
type SigninStatus = ({ status: "connected"; account?: string; /** A person signed in or pasted a key just now; a check of the saved one says nothing of who. */ signin?: Record<string, never> } | { status: "needs_connect"; account?: null; forget?: true } | { status: "problem"; problem: string; reason: Reason }) & { /** When the check behind this began: older than a newer sign-in, it changes nothing. */ observedAt?: number };
export type Checked = true | { kind: ModelErrorKind; message: string };
export type Connected = { state: "connected"; account: string };

export type ProviderSigninDeps = {
  store: Store;
  /** Writes the provider connection's status (the connection-status record, which the Settings screen and the banner read). */
  report(ws: WorkspaceId, id: string, s: SigninStatus): Promise<unknown>;
  /** The vault: `chatgpt_tokens` (the plan login) and `claude_account` (only the account's address). */
  credentials: SaveSecretPort;
  now(): number;
  log(msg: string, fields?: Record<string, unknown>): void;
  fetch?: typeof fetch;
  issuer?: string;
  apiBase?: string;
  /** The claude box: `spawn` starts one run in it (the launcher starts the box itself). */
  claude?: { spawn(run: ClaudeRun): BoxProcess; urlWaitMs?: number; exitWaitMs?: number; commandMs?: number; changed?(): void };
  /** The providers that take a pasted key (`Provider.key`): the vault secret it lives in and its live check. */
  keys?: Partial<Record<ProviderId, { secret: string; check(key: string): Promise<Checked>; /** Whether the vendor says it takes the key, asked without a model call: what the automatic recheck spends. */ accepts?(key: string): Promise<boolean> }>>;
};

/** A real call on the provider: its model list loaded and one short answer streamed to the end. */
export async function probe(p: Provider, model: string): Promise<Checked> {
  // A dropped connection or a timed-out stream is a passing failure of the check, never an error of the request.
  let res: Response;
  let text: string;
  try {
    res = await p.send({ model, input: [{ role: "user", content: [{ type: "input_text", text: "Reply with: ok" }] }], stream: true }, { signal: AbortSignal.timeout(90_000), affinity: "signin" });
    text = await res.text();
  } catch (e) {
    return { kind: "transient", message: `the test call didn't finish (${errText(e)})` };
  }
  if (!res.ok) {
    const c = p.classify(res.status, text);
    return { kind: c.kind, message: c.message };
  }
  return /response\.completed/.test(text) ? true : { kind: "transient", message: "the test call didn't finish" };
}

/** A pasted key's live check: the provider built around the candidate key alone answers one real call. */
export const keyCheck = (make: (key: string) => Provider) => (key: string) => {
  const p = make(key);
  return probe(p, p.picks().default.model);
};

/** A check's outcome as the connection's status: connected, signed out when the provider refuses the login, otherwise failing with its words. */
export const reportCheck = (d: Pick<ProviderSigninDeps, "report">, ws: WorkspaceId, id: string, r: Checked | { account: string }, o: { observedAt?: number; signin?: Record<string, never> } = {}) => {
  const { signin, ...at } = o;
  const by = signin ? { signin } : {};
  if (r === true) return d.report(ws, id, { status: "connected", ...by, ...at });
  if ("account" in r) return d.report(ws, id, { status: "connected", account: r.account, ...by, ...at });
  return d.report(ws, id, { ...(r.kind === "auth" ? { status: "needs_connect" } : { status: "problem", problem: r.message, reason: r.kind === "quota" ? "http_429" : r.kind === "transient" ? "unavailable" : "check_failed" }), ...at });
};
