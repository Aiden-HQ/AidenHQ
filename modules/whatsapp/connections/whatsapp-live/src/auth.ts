// Sign-in: the board's QR device sign-in (services/board/src/device-signin.ts, mode qr, with `phone`) over wa's pairing, plus
// session health. WhatsApp unlinking the device (logged out, about 14 days without the phone using WhatsApp, about 30 days
// inactive) tells the owner once (a connection need plus one deduplicated notice). A ban or a "client outdated" signal stops
// everything: wa is closed, nothing is sent or received, one notice names the signal, and nothing relinks by itself: relinking is
// the owner's Connect. Our own close (SIGTERM) and Disconnect are never a halt.
import { existsSync, rmSync } from "node:fs";
import type { Logger } from "pino";
import { stripDevice, type Me } from "./filter.js";
import type { Kernel } from "./kernel.js";
import { ACCOUNT_TABLES, type Store } from "./store.js";
import { WaError, type WaClient, type WaEvent } from "./wa.js";

/** A row the board shows on the sign-in's card (services/board/src/mcpauth.ts McpAuthStatus.lines). */
export type Line = { label: string; value: string; state: "ok" | "warn" | "error" };
/** The board's McpAuthStatus, as this service answers it. */
export type AuthStatus = { state: "missing" | "ok" | "expired"; configured: true; since: string; detail?: string; login?: string; lines?: Line[] };
export type DeviceView = { state: "idle" | "pending" | "ok" | "expired" | "denied" | "cancelled" | "failed"; detail?: string; qr?: string };

/** A refusal the board shows as given (400). */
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

export interface Auth {
  status(): AuthStatus;
  deviceStart(): Promise<{ qr: string; expires_in: number; interval: number }>;
  deviceState(): DeviceView;
  /** The 8-character code to type in WhatsApp (Link with phone number), for a number in international format. */
  phone(number: string): Promise<{ code: string; expires_in: number }>;
  cancel(): void;
  /** logout (ends the link in WhatsApp too), deletes wa's session and every stored row, then exits for a fresh start. */
  disconnect(): Promise<void>;
  /** Our own close (SIGTERM). */
  close(): Promise<void>;
  /** Set while connected (not halted, not closing). */
  wa(): WaClient | undefined;
  me(): Me | undefined;
  /** Starts wa again after a restart when a session exists and nothing halted it. */
  resume(): Promise<void>;
  setProgress(fn: () => string | undefined): void;
}

export function createAuth(o: {
  /** Spawns wa (its fatal exit is the caller's: the service exits and the container restarts). */
  open: () => WaClient;
  hasSession: () => boolean;
  /** Everything but the sign-in's own events (messages, mute, contacts…): ingest. */
  dispatch: (e: WaEvent) => Promise<void>;
  /** Deletes the warehouse copy (src_whatsapp) on Disconnect or when another account links. */
  purgeWarehouse?: () => Promise<void>;
  /** Stops the outbox drains (Disconnect: nothing of the old account may land after the purge). */
  quiesce?: () => void;
  /** The Aiden chat, once, after pairing. */
  onPaired: () => Promise<void>;
  store: Store;
  dataDir: string;
  kernel: Pick<Kernel, "notify" | "need">;
  log: Pick<Logger, "info" | "warn" | "error">;
  now?: () => number;
  exit?: (code: number) => void;
}): Auth {
  const { store, log, kernel } = o;
  const now = o.now ?? Date.now;
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let client: WaClient | undefined;
  let state: "idle" | "connecting" | "pairing" | "connected" = "idle";
  let since = new Date(now()).toISOString();
  let qr: string | undefined;
  let attempt: { started: number; cancelled?: boolean } | undefined;
  let me: Me | undefined = (() => {
    try {
      return JSON.parse(store.getKv("me") ?? "null") ?? undefined;
    } catch {
      return undefined;
    }
  })();
  let ours = false;
  let purging: Promise<void> = Promise.resolve();
  let progress: () => string | undefined = () => undefined;
  const waiters = new Set<() => void>();
  const haltReason = () => store.getKv("halt") || undefined;
  const setState = (s: typeof state) => {
    state = s;
    since = new Date(now()).toISOString();
    for (const w of waiters) w();
  };

  /** Tells the owner once per halt: a connection need and one deduplicated notice; retried until both landed. */
  function report(reason: string): void {
    if (store.getKv("halt_notified") === reason) return;
    const text = HALTS[reason] ?? UNLINKED;
    void Promise.all([kernel.need("expired", text.slice(0, 200)), kernel.notify(text, `whatsapp:halt:${reason}`)])
      .then(() => store.setKv("halt_notified", reason))
      .catch((err) => {
        log.warn({ err: String(err).slice(0, 200) }, "halt reports not delivered; retrying in a minute");
        setTimeout(() => void (haltReason() && report(haltReason()!)), 60_000).unref?.();
      });
  }

  /** Stops everything and remembers why. A logged-out link is dead (a fresh Connect pairs again); a ban or outdated client is never retried. */
  async function halt(reason: string): Promise<void> {
    store.setKv("halt", reason);
    log.warn({ reason }, "whatsapp halted");
    const old = client;
    client = undefined;
    attempt = undefined;
    ours = true;
    setState("idle");
    await old?.close().catch(() => undefined);
    ours = false;
    report(reason);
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
          attempt = undefined;
          qr = undefined;
          store.setKv("halt", "");
          store.setKv("halt_notified", "");
        }
        const c = client;
        const who = await c?.call<{ jid: string; lid?: string; phone?: string; push_name?: string }>("me").catch(() => undefined);
        if (client !== c) return; // cancelled, replaced or halted while we asked: this client is not the link any more
        if (who?.jid) {
          // Another account than the one this store holds: nothing of the old one stays readable or sendable.
          if (me?.jid && stripDevice(me.jid) !== stripDevice(who.jid)) {
            store.tx(() => {
              for (const t of ACCOUNT_TABLES) store.db.exec(`DELETE FROM ${t}`);
            });
            // The new account's events wait (default branch below) until the old copy is gone, so the two never share the tables.
            purging = (o.purgeWarehouse?.() ?? Promise.resolve()).catch((err) => {
              log.warn({ err: String(err).slice(0, 200) }, "warehouse copy of the old account not cleared");
              void kernel.notify("The warehouse copy of the previous WhatsApp account could not be deleted. Disconnect WhatsApp and connect again to clear it.", "whatsapp:purge-failed").catch(() => undefined);
            });
            await purging;
          }
          me = who;
          store.setKv("me", JSON.stringify(who));
        }
        // Nothing private reaches the Aiden chat until ensureChat has confirmed the group holds only the owner.
        if (store.getKv("aiden_chat")) store.setKv("aiden_suspended", "1");
        setState("connected");
        // The Aiden chat is created once (a failure is retried at the next connect, never twice).
        await o.onPaired().catch((err) => log.warn({ err: String(err).slice(0, 200) }, "the Aiden chat could not be set up; retrying at the next connect"));
        return;
      }
      case "disconnected":
        if (state === "connected") setState("connecting"); // wa reconnects by itself
        return;
      case "logged_out":
      case "banned":
      case "client_outdated":
        await halt(e.event);
        return;
      default:
        await purging;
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
    setState("pairing");
    return open();
  }

  return {
    status() {
      const why = haltReason();
      if (why) return { state: "expired", configured: true, since, detail: HALTS[why] ?? UNLINKED };
      if (state === "connected") {
        const line = progress();
        const login = me ? [me.push_name, me.phone ? `+${me.phone}` : undefined].filter(Boolean).join(" ") : undefined;
        return { state: "ok", configured: true, since, ...(login ? { login } : {}), ...(line ? { lines: [{ label: "History", value: line, state: "ok" as const }] } : {}) };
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
      if (!attempt) return { state: "idle" };
      if (attempt.cancelled) return { state: "cancelled" };
      if (now() - attempt.started > ATTEMPT_MS) return { state: "expired", detail: "The sign-in took too long: press Connect again." };
      return { state: "pending", ...(qr ? { qr } : {}) };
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
      o.quiesce?.();
      ours = true;
      const c = client;
      client = undefined;
      if (c) {
        await c.call("logout").catch((err) => log.warn({ err: String(err).slice(0, 200) }, "logout failed; the link may stay in WhatsApp's Linked devices"));
        await c.close();
      }
      rmSync(`${o.dataDir}/wa`, { recursive: true, force: true });
      // A failed purge keeps the local rows and answers the board, so Disconnect can be pressed again (it re-runs the purge);
      // the service still restarts idle, so a later Connect starts from a clean process.
      await o.purgeWarehouse?.().catch((err) => {
        log.warn({ err: String(err).slice(0, 200) }, "warehouse copy not cleared; restarting idle");
        setTimeout(() => exit(0), 200).unref?.();
        throw new AuthInputError("Couldn't delete the warehouse copy; try Disconnect again.");
      });
      store.tx(() => {
        for (const t of ACCOUNT_TABLES) store.db.exec(`DELETE FROM ${t}`);
      });
      log.info("whatsapp disconnected; restarting idle");
      setTimeout(() => exit(0), 200).unref?.(); // after the board has its answer
    },

    async close() {
      ours = true;
      await client?.close();
    },

    wa: () => (state === "connected" && client && !ours ? client : undefined),
    me: () => me,
    async resume() {
      if (client) return;
      const halted = haltReason();
      if (halted) return report(halted); // a notice lost to a restart is sent again (report skips one already delivered)
      if (!o.hasSession()) return;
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
    setProgress(fn) {
      progress = fn;
    },
  };
}
export const sessionExists = (dataDir: string) => existsSync(`${dataDir}/wa/session.db`);
