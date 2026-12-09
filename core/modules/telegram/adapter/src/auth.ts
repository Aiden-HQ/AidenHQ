// Sign-in: the QR device sign-in over TDLib's authorization states (served as the adapter's own tools, reached through the kernel's
// `signin.start`), plus session health. The 2FA password passes straight to TDLib and is never stored or logged. A session Telegram
// revoked shows as `expired` in `status()` (the kernel's health read tells the owner) and restarts the service idle; our own close
// (SIGTERM) and Disconnect are never a revoke.
import { existsSync, rmSync } from "node:fs";
import type { Store } from "./store.js";
import { TdError, type Me, type TdClient, type TdUpdate } from "./td.js";
import type * as Td from "./tdlib-types.js";

export type Log = { info(f: object, msg?: string): void; warn(f: object, msg?: string): void; error(f: object, msg?: string): void };
export type AuthStatus = { state: "missing" | "ok" | "expired"; configured: boolean; since: string; detail?: string; login?: string };
type DeviceView = {
  state: "idle" | "reconnecting" | "pending" | "secret" | "ok" | "expired" | "denied" | "cancelled" | "failed";
  detail?: string; qr?: string; secret?: { label: string; hint?: string };
};

/** A refusal the owner sees as given: TDLib's words for a wrong password, or a step out of order. */
export class AuthInputError extends Error {
  status = 400;
}

export interface Auth {
  status(): AuthStatus;
  deviceStart(): Promise<{ qr: string; expires_in: number; interval: number }>;
  deviceState(): DeviceView;
  deviceSecret(value: string): Promise<void>;
  cancel(): void;
  disconnect(): Promise<void>;
  close(): Promise<void>;
  td(): TdClient | undefined;
  me(): Me | undefined;
  notices(): Notice[];
  onReady(fn: (td: TdClient) => void): void;
}

const NOTICE = "Telegram signed AidenHQ out (the session was ended in Telegram, or the account was deactivated). Reconnect it on the board: Connections, Telegram.";
/** What the owner is to be told, under a key that names this very sign-out: the module's worker hands it to the host's `notify`, so a retry tells them once. */
export type Notice = { key: string; kind: "alert"; text: string };
const REVOKED = /AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/;
const ATTEMPT_MS = 300_000;
// A saved session that TDLib has not opened by now is not going to open by itself.
const OPEN_MS = 120_000;
// TDLib states before it loads a saved session; a fresh signed-out start reaches WaitPhoneNumber instead.
const STARTING = new Set(["authorizationStateWaitTdlibParameters", "authorizationStateWaitEncryption"]);
const sessionExists = (dataDir: string) => existsSync(`${dataDir}/tdlib`);

const toMe = (u: Td.user): Me => ({ user_id: u.id, usernames: u.usernames?.active_usernames ?? [], name: [u.first_name, u.last_name].filter(Boolean).join(" ") });

export function createAuth(o: {
  /** Whether api_id and api_hash are set (read on each call: the owner pastes them while the service runs). */
  configured: () => boolean;
  open: () => TdClient;
  store: Store;
  dataDir: string;
  log: Log;
  now?: () => number;
  exit?: (code: number) => void;
}): Auth {
  const { store, log } = o;
  const now = o.now ?? Date.now;
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let client: TdClient | undefined;
  let openedAt: number | undefined;
  let state: string | undefined;
  let since = new Date(now()).toISOString();
  let link: string | undefined;
  let hint: string | undefined;
  let attempt: { started: number; cancelled?: boolean; detail?: string } | undefined;
  let me: Me | undefined;
  let ours = false;
  let generation = 0; // each opened client's updates count only while it is the current one
  let closing: Promise<void> | undefined; // a cancelled attempt's client, closing: the next start waits for it
  const readyFns: ((td: TdClient) => void)[] = [];
  const waiters = new Set<() => void>();

  const revokedReason = () => store.getKv("revoked") || undefined;
  function revoked(why: string): void {
    if (ours || revokedReason()) return;
    store.setKv("revoked", why);
    store.setKv("revoked_at", new Date(now()).toISOString());
    since = new Date(now()).toISOString();
    log.warn({ why }, "telegram session revoked");
  }

  const wrapped: TdClient = {
    async invoke(req) {
      try {
        return await client!.invoke(req);
      } catch (err) {
        if (err instanceof TdError && REVOKED.test(err.message)) revoked(err.message);
        throw err;
      }
    },
    onUpdate: (fn) => client!.onUpdate(fn),
    close: () => client!.close(),
  };

  function onState(s: Td.AuthorizationState): void {
    state = s._;
    since = new Date(now()).toISOString();
    if (s._ === "authorizationStateWaitOtherDeviceConfirmation") link = s.link;
    if (s._ === "authorizationStateWaitPassword") hint = s.password_hint || undefined;
    if (s._ === "authorizationStateReady") {
      attempt = undefined;
      store.setKv("revoked", "");
      // This client's own identity only: the previous client's is forgotten until getMe answers, so a write bound to an account is
      // refused rather than checked against a stale one.
      me = undefined;
      for (const fn of readyFns) fn(wrapped);
      void wrapped.invoke<Td.user>({ _: "getMe" }).then((u) => void (me = toMe(u)), (err) => log.warn({ err: String(err).slice(0, 200) }, "getMe failed"));
    }
    if (s._ === "authorizationStateLoggingOut" && !ours) revoked("logged out by Telegram");
    if (s._ === "authorizationStateClosed") {
      client = undefined;
      if (!ours) {
        log.warn({}, "TDLib closed; restarting idle for a fresh sign-in");
        revoked("session closed by Telegram");
        exit(0);
      }
    }
    for (const w of waiters) w();
  }

  function onUpdate(u: TdUpdate): void {
    if (u._ === "updateAuthorizationState") onState((u as unknown as Td.updateAuthorizationState).authorization_state); // as: a TDLib update is typed by its `_`
    else if (u._ === "error" && typeof u.message === "string" && REVOKED.test(u.message)) revoked(u.message);
  }

  function ensureClient(): void {
    if (client || !o.configured()) return;
    const gen = ++generation;
    client = o.open();
    openedAt = now();
    client.onUpdate((u) => void (gen === generation && onUpdate(u)));
  }

  function waitFor(states: string[], ms: number): Promise<void> {
    if (state && states.includes(state)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!state || !states.includes(state)) return;
        clearTimeout(t);
        waiters.delete(check);
        resolve();
      };
      const t = setTimeout(() => {
        waiters.delete(check);
        reject(new AuthInputError(`Telegram didn't answer in time (${state ?? "starting"}); try again`));
      }, ms);
      waiters.add(check);
    });
  }

  ensureClient(); // a session that exists already goes straight to Ready

  const READY = "authorizationStateReady";
  return {
    status() {
      if (!o.configured()) return { state: "missing", configured: false, since };
      const why = revokedReason();
      if (why) return { state: "expired", configured: true, since, detail: "Telegram signed AidenHQ out: reconnect it." };
      if (state === READY) {
        const login = me ? (me.usernames[0] ? `@${me.usernames[0]}` : me.name) : undefined;
        return { state: "ok", configured: true, since, ...(login ? { login } : {}) };
      }
      return { state: "missing", configured: true, since, detail: "Not signed in: Connect, then scan the QR code in Telegram." };
    },

    async deviceStart() {
      if (!o.configured()) throw new AuthInputError("Paste the api_id and api_hash from my.telegram.org first.");
      // A session Telegram revoked can still read Ready until TDLib's next update: close that client (once, whoever asks) so Connect opens a fresh one.
      if (revokedReason() && client && state === READY && !closing) {
        const old = client;
        ours = true;
        generation++;
        closing = old.close().catch((err) => void log.warn({ err: String(err).slice(0, 200) }, "closing the revoked client failed")).finally(() => {
          client = undefined;
          state = link = hint = undefined;
          ours = false;
          closing = undefined;
        });
      }
      await closing;
      ensureClient();
      if (state === READY) throw new AuthInputError("Telegram is signed in already.");
      attempt = { started: now() };
      await waitFor(["authorizationStateWaitPhoneNumber", "authorizationStateWaitOtherDeviceConfirmation", "authorizationStateWaitPassword", READY], 20_000);
      if (state === "authorizationStateWaitPhoneNumber") {
        await wrapped.invoke({ _: "requestQrCodeAuthentication", other_user_ids: [] });
        await waitFor(["authorizationStateWaitOtherDeviceConfirmation", "authorizationStateWaitPassword", READY], 20_000);
      }
      return { qr: link ?? "", expires_in: ATTEMPT_MS / 1000, interval: 2 };
    },

    deviceState() {
      if (state === READY && !revokedReason()) return { state: "ok" };
      if (!attempt) {
        // A carried session opening its TDLib database: no pairing attempt is in progress, but the session exists.
        if (o.configured() && !revokedReason() && sessionExists(o.dataDir) && (state === undefined || STARTING.has(state))) {
          if (now() - (openedAt ?? now()) < OPEN_MS) return { state: "reconnecting" };
          return { state: "failed", detail: "Telegram did not open the saved session: press Connect again." };
        }
        return { state: "idle" };
      }
      if (attempt.cancelled) return { state: "cancelled" };
      if (now() - attempt.started > ATTEMPT_MS) return { state: "expired", detail: "The sign-in took too long: press Connect again." };
      if (state === "authorizationStateWaitPassword")
        return { state: "secret", secret: { label: "Two-step verification password", ...(hint ? { hint } : {}) }, ...(attempt.detail ? { detail: attempt.detail } : {}) };
      if (state === "authorizationStateClosed" || state === "authorizationStateLoggingOut") return { state: "failed", detail: "Telegram closed the sign-in: press Connect again." };
      return { state: "pending", ...(link ? { qr: link } : {}) };
    },

    async deviceSecret(value) {
      if (state !== "authorizationStateWaitPassword") throw new AuthInputError("Telegram isn't asking for a password now.");
      // A sign-in the owner was told had expired (or cancelled) never completes by a late password.
      if (!attempt || attempt.cancelled || now() - attempt.started > ATTEMPT_MS) throw new AuthInputError("The sign-in took too long: press Connect again.");
      try {
        await wrapped.invoke({ _: "checkAuthenticationPassword", password: value });
        if (attempt) delete attempt.detail;
      } catch (err) {
        // TDLib's words only (PASSWORD_HASH_INVALID): never the value.
        const words = err instanceof TdError ? err.message : "Telegram couldn't check the password; try again.";
        if (attempt) attempt.detail = words;
        throw new AuthInputError(words);
      }
    },

    cancel() {
      if (!attempt) return;
      attempt.cancelled = true;
      // A QR already shown stays scannable in TDLib (and a password step stays open): close that client, in process, and let the
      // next start open a fresh one (no restart: the board's Connect again follows a cancel at once).
      const old = client;
      if (old && state !== READY) {
        ours = true;
        generation++; // the old client's late updates are ignored
        closing = old.close().catch((err) => void log.warn({ err: String(err).slice(0, 200) }, "closing the cancelled attempt failed")).finally(() => {
          // TDLib keeps a pending QR token and password challenge in its database: the next start must not resume this attempt. Nothing is signed in here.
          rmSync(`${o.dataDir}/tdlib`, { recursive: true, force: true });
          client = undefined;
          state = link = hint = undefined;
          ours = false;
          closing = undefined;
        });
      }
    },

    async disconnect() {
      await closing; // a cancelled attempt's client is closing: wait, then log out only what is open
      ours = true;
      if (client) {
        await client.invoke({ _: "logOut" });
        await waitFor(["authorizationStateClosed"], 30_000);
      }
      rmSync(`${o.dataDir}/tdlib`, { recursive: true, force: true });
      store.setKv("revoked", "");
      log.info({}, "telegram disconnected; restarting idle");
      setTimeout(() => exit(0), 200).unref?.(); // after the board has its answer
    },

    async close() {
      ours = true;
      if (client) await client.close();
    },

    notices: () => (revokedReason() ? [{ key: `telegram:session:${store.getKv("revoked_at")}`, kind: "alert", text: NOTICE }] : []),
    td: () => (state === READY && client ? wrapped : undefined),
    me: () => me,
    onReady(fn) {
      readyFns.push(fn);
      if (state === READY && client) fn(wrapped);
    },
  };
}
