// Sign-in: QR or phone-code pairing over wa (served as the adapter's own tools, reached through the kernel's `signin.start`), plus session
// health. WhatsApp unlinking the device (logged out, ~14 days without the phone using WhatsApp, ~30 days inactive) shows as `expired` in
// `status()`, which the kernel's health read (`whatsapp_owner`) turns into the owner's notice.
// A ban or a "client outdated" signal stops everything (wa closed, nothing sent or received) and nothing relinks by itself: relinking is
// the owner's Connect. Our own close (SIGTERM) and Disconnect are never a halt.
import { existsSync, rmSync } from "node:fs";
import { stripDevice, type Me } from "./filter.js";
import { ACCOUNT_TABLES, type Store } from "./store.js";
import { WaError, type WaClient, type WaEvent } from "./wa.js";

export type Log = { info(f: object, msg?: string): void; warn(f: object, msg?: string): void; error(f: object, msg?: string): void };
export type AuthStatus = { state: "missing" | "ok" | "expired"; configured: true; since: string; detail?: string; login?: string };
type DeviceView = { state: "idle" | "reconnecting" | "pending" | "ok" | "expired" | "denied" | "cancelled" | "failed"; detail?: string; qr?: string; /** The phone-number link's code, until that attempt ends. */ code?: string; /** Paired, with the account still being read: no QR or code is waited on. */ linking?: boolean };

export class AuthInputError extends Error {
  status = 400;
}

const ATTEMPT_MS = 300_000;
const QR_WAIT_MS = 20_000;
const PHONE_CODE_S = 160;
const UNLINKED = "WhatsApp unlinked AidenHQ (you removed it in Linked devices, or WhatsApp ended it: it does that when the phone hasn't opened WhatsApp for about 14 days, or a linked device stays inactive for about 30). Reconnect it on the board: Connections, WhatsApp.";
const HALTS: Record<string, string> = {
  banned: "WhatsApp restricted the account (a ban signal). AidenHQ stopped reading and sending and will not reconnect on its own. Check the account in WhatsApp, then reconnect on the board when you want to.",
  client_outdated: "WhatsApp says AidenHQ's WhatsApp client is out of date. AidenHQ stopped reading and sending and will not reconnect on its own. Update AidenHQ, then reconnect on the board.",
  logged_out: UNLINKED,
};

/** What the owner is to be told, under a key that names this very halt: the module's worker hands it to the host's `notify`, so a retry tells them once. */
export type Notice = { key: string; kind: "alert"; text: string };

export interface Auth {
  status(): AuthStatus;
  deviceStart(): Promise<{ qr: string; expires_in: number; interval: number }>;
  deviceState(): DeviceView;
  /** The 8-character code to type in WhatsApp (Link with phone number), for a number in international format. */
  phone(number: string): Promise<{ code: string; expires_in: number }>;
  cancel(): void;
  /** logout (ends the link in WhatsApp too), deletes wa's session and every stored row, then exits for a fresh start. */
  disconnect(): Promise<void>;
  close(): Promise<void>;
  wa(): WaClient | undefined;
  me(): Me | undefined;
  notices(): Notice[];
  /** Starts wa again after a restart when a session exists and nothing halted it. */
  resume(): Promise<void>;
}

export function createAuth(o: {
  open: () => WaClient;
  hasSession: () => boolean;
  dispatch: (e: WaEvent) => Promise<void>;
  store: Store;
  dataDir: string;
  log: Log;
  now?: () => number;
  exit?: (code: number) => void;
}): Auth {
  const { store, log } = o;
  const now = o.now ?? Date.now;
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let client: WaClient | undefined;
  let state: "idle" | "connecting" | "pairing" | "connected" = "idle";
  let since = new Date(now()).toISOString();
  let qr: string | undefined;
  let linking = false; // paired, and the account not read yet: the link is still pending
  let phoneCode: { code: string; until: number } | undefined;
  let attempt: { started: number; cancelled?: boolean } | undefined;
  // The account this store holds (to notice another linking), and the account the current client has itself named: a write bound to an
  // account is checked against the latter only, so a client that cannot say who it is sends nothing bound.
  const known: Me | undefined = (() => {
    try {
      return JSON.parse(store.getKv("me") ?? "null") ?? undefined;
    } catch {
      return undefined;
    }
  })();
  let holds = known;
  let me: Me | undefined;
  let ours = false;
  const waiters = new Set<() => void>();
  const haltReason = () => store.getKv("halt") || undefined;
  const setState = (s: typeof state) => {
    state = s;
    since = new Date(now()).toISOString();
    for (const w of waiters) w();
  };

  /** Stops everything and remembers why. A logged-out link is dead (a fresh Connect pairs again); a ban or outdated client is never retried. */
  async function halt(reason: string): Promise<void> {
    store.setKv("halt", reason);
    store.setKv("halt_at", new Date(now()).toISOString());
    log.warn({ reason }, "whatsapp halted");
    const old = client;
    client = undefined;
    attempt = undefined;
    ours = true;
    setState("idle");
    // ignore: already closed or gone
    await old?.close().catch(() => undefined);
    ours = false;
  }

  async function onEvent(e: WaEvent): Promise<void> {
    switch (e.event) {
      case "qr":
        qr = String(e.data?.code ?? "");
        for (const w of waiters) w();
        return;
      case "paired":
      case "connected": {
        if (e.event === "paired") {
          linking = true;
          attempt = undefined;
          qr = undefined;
          store.setKv("halt", "");
        }
        const c = client;
        me = undefined;
        // ignore: a failed read reads as none
        const who = await c?.call<{ jid: string; lid?: string; phone?: string; push_name?: string }>("me").catch(() => undefined);
        linking = false;
        if (client !== c) return; // cancelled, replaced or halted while we asked
        if (who?.jid) {
          // Another account than the one this store holds: nothing of the old one stays readable or sendable.
          if (holds?.jid && stripDevice(holds.jid) !== stripDevice(who.jid)) {
            store.tx(() => {
              for (const t of ACCOUNT_TABLES) store.db.exec(`DELETE FROM ${t}`);
            });
          }
          me = who;
          holds = who;
          store.setKv("me", JSON.stringify(who));
        }
        setState("connected");
        await o.dispatch(e);
        return;
      }
      case "disconnected":
        if (state === "connected") setState("connecting");
        await o.dispatch(e); // the events handler owes what the dropped link could not prove
        return;
      case "logged_out":
      case "banned":
      case "client_outdated":
        await halt(e.event);
        return;
      default:
        await o.dispatch(e);
    }
  }

  function open(): WaClient {
    if (client) return client;
    const c = o.open();
    c.onEvent((e) => (c === client ? onEvent(e) : undefined)); // a replaced or closed client's late events are ignored
    client = c;
    return c;
  }

  const waitFor = (ok: () => boolean, ms: number, what: string): Promise<void> =>
    ok()
      ? Promise.resolve()
      : new Promise((resolve, reject) => {
          const check = () => {
            if (!ok()) return;
            clearTimeout(t);
            waiters.delete(check);
            resolve();
          };
          const t = setTimeout(() => {
            waiters.delete(check);
            reject(new AuthInputError(`WhatsApp didn't answer in time (${what}); try again`));
          }, ms);
          waiters.add(check);
        });

  /** Connect is the owner's: it clears a halt and pairs afresh. */
  function begin(): WaClient {
    if (state === "connected" && !haltReason()) throw new AuthInputError("WhatsApp is signed in already.");
    // A paired session reconnecting by itself: pairing over it fails (already paired) and cancelling would close the live client.
    if (state === "connecting" && client) throw new AuthInputError("WhatsApp is reconnecting: wait a moment, then check its status.");
    // A halted link (ban, outdated client) keeps its session, and wa refuses to pair over one: Connect pairs afresh.
    if (haltReason()) for (const f of ["session.db", "session.db-wal", "session.db-shm"]) rmSync(`${o.dataDir}/wa/${f}`, { force: true });
    store.setKv("halt", "");
    attempt = { started: now() };
    qr = undefined;
    phoneCode = undefined;
    setState("pairing");
    return open();
  }

  return {
    status() {
      const why = haltReason();
      if (why) return { state: "expired", configured: true, since, detail: HALTS[why] ?? UNLINKED };
      if (state === "connected") {
        const login = me ? [me.push_name, me.phone ? `+${me.phone}` : undefined].filter(Boolean).join(" ") : undefined;
        return { state: "ok", configured: true, since, ...(login ? { login } : {}) };
      }
      if (client && state === "connecting") return { state: "missing", configured: true, since, detail: "Reconnecting to WhatsApp…" };
      return { state: "missing", configured: true, since, detail: "Not linked: Connect, then scan the QR code in WhatsApp (Settings, Linked devices, Link a device)." };
    },

    async deviceStart() {
      const c = begin();
      await c.call("pair_qr");
      await waitFor(() => !!qr || state === "connected", QR_WAIT_MS, "the QR code");
      return { qr: qr ?? "", expires_in: ATTEMPT_MS / 1000, interval: 2 };
    },

    deviceState() {
      if (state === "connected" && !haltReason()) return { state: "ok" };
      if (linking) return { state: "pending", linking: true };
      // A carried session reconnecting by itself: no pairing attempt is in progress, but the link still exists.
      if (state === "connecting" && !haltReason()) return { state: "reconnecting" };
      if (!attempt) return { state: "idle" };
      if (attempt.cancelled) return { state: "cancelled" };
      if (now() - attempt.started > ATTEMPT_MS) return { state: "expired", detail: "The sign-in took too long: press Connect again." };
      if (phoneCode && now() > phoneCode.until) return { state: "expired", detail: "The code expired before it was typed: press Connect again." };
      return { state: "pending", ...(qr ? { qr } : {}), ...(phoneCode ? { code: phoneCode.code } : {}) };
    },

    async phone(number) {
      const digits = number.replace(/^\+/, "");
      if (!/^[1-9][0-9]{6,14}$/.test(digits)) throw new AuthInputError("Enter your number in international format, digits only (for example 447700900123).");
      // wa makes a code only on a client that has not started a QR channel: a QR already shown is dropped for a fresh client.
      const prior = attempt;
      if (state === "pairing" && client) {
        const old = client;
        client = undefined;
        qr = undefined;
        ours = true;
        await old.close();
        ours = false;
        if (prior?.cancelled) throw new AuthInputError("The sign-in was cancelled.");
      }
      const c = begin();
      try {
        const r = await c.call<{ code: string }>("pair_phone", { phone: digits });
        phoneCode = { code: r.code, until: now() + PHONE_CODE_S * 1000 };
        return { code: r.code, expires_in: PHONE_CODE_S };
      } catch (err) {
        throw new AuthInputError(err instanceof WaError ? `WhatsApp refused that number: ${err.message}` : "WhatsApp couldn't make a code; try again.");
      }
    },

    cancel() {
      if (attempt) attempt.cancelled = true;
      if (state === "pairing") {
        // A QR or code already shown stays usable inside wa: close that client, in process, and let the next start open a fresh one.
        const old = client;
        client = undefined;
        qr = undefined;
        ours = true;
        setState("idle");
        void old?.close().finally(() => void (ours = false));
      }
    },

    async disconnect() {
      const c = client;
      if (c) {
        // A link WhatsApp already ended (halted) has nothing to log out; otherwise a failed logout keeps the session, so the owner can try again.
        const out = haltReason() ? undefined : await c.call("logout").then(() => undefined, (err: unknown) => err);
        if (out) {
          log.warn({ err: String(out).slice(0, 200) }, "logout failed; the session is kept for another try");
          throw new AuthInputError("WhatsApp couldn't be reached to unlink this device: try again in a moment.");
        }
      }
      ours = true;
      client = undefined;
      await c?.close();
      rmSync(`${o.dataDir}/wa`, { recursive: true, force: true });
      store.tx(() => {
        for (const t of ACCOUNT_TABLES) store.db.exec(`DELETE FROM ${t}`);
      });
      log.info({}, "whatsapp disconnected; restarting idle");
      setTimeout(() => exit(0), 200).unref?.(); // after the board has its answer
    },

    async close() {
      ours = true;
      await client?.close();
    },

    wa: () => (state === "connected" && client && !ours ? client : undefined),
    me: () => me,
    notices: () => {
      const why = haltReason();
      return why ? [{ key: `whatsapp:halt:${why}:${store.getKv("halt_at")}`, kind: "alert", text: HALTS[why] ?? UNLINKED }] : [];
    },
    async resume() {
      if (client) return;
      if (haltReason() || !o.hasSession()) return;
      setState("connecting");
      const c = open();
      const current = () => client === c;
      for (let wait = 5_000; current(); wait = Math.min(wait * 2, 300_000)) {
        try {
          await c.call("connect");
          return;
        } catch (err) {
          log.warn({ err: String(err).slice(0, 200) }, "connect failed");
          if (!current()) return;
          // Only "not paired" is final (WhatsApp removed the device while we were down): idle, the board offers Connect.
          // Anything else (the network or WhatsApp unreachable at boot) keeps the paired session and retries.
          if (err instanceof WaError && err.code === "not_paired") {
            client = undefined;
            setState("idle");
            void c.close();
            return;
          }
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    },
  };
}
export const sessionExists = (dataDir: string) => existsSync(`${dataDir}/wa/session.db`);
