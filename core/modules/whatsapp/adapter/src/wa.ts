// The only door to WhatsApp: `wa`, a Go program (whatsmeow) run as a child and spoken to in JSON lines: requests {id, call, args} get {id, ok, result | error}; events {event, seq, data} come unasked.
// An event whose handler resolves is acked ({call: "ack", args: {seq}}): whatsmeow's synchronous handler waits for it, so WhatsApp redelivers anything lost before commit. Tests use test/fake-wa.ts. Nothing sets presence or sends a read receipt: the protocol has no call for either.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type WaCall =
  | "connect" | "pair_qr" | "pair_phone" | "logout" | "send" | "react" | "edit" | "revoke" | "forward" | "group_create" | "group_info" | "contacts" | "me";

export type WaEvent = { event: string; seq?: number; data?: Record<string, unknown> };
// A line from wa: a response ({id, ok, result | error}) or an event ({event, seq, data}).
type Wire = { id?: unknown; ok?: boolean; result?: unknown; error?: { code?: unknown; message?: unknown }; event?: unknown; seq?: number; data?: Record<string, unknown> };

/** A request wa answered ok:false, or never answered. `code` is wa's own word ("timeout" when it never did). */
export class WaError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WaError";
    this.code = code;
  }
}

export interface WaClient {
  call<T>(call: WaCall, args?: Record<string, unknown>): Promise<T>;
  /** One handler: its promise gates the ack; a rejection is fatal (onFatal), so the unacked event is redelivered. */
  onEvent(fn: (e: WaEvent) => Promise<void> | void): void;
  close(): Promise<void>;
}

/** The events wa holds until they are acknowledged; mute, archive, contact and push_name are not acked. */
const DURABLE = new Set(["message", "history", "receipt"]);
const CALL_TIMEOUT_MS = 60_000;

export function openWa(o: { bin: string; args?: string[]; dataDir: string; onFatal: (why: string) => void }): WaClient {
  const child = spawn(o.bin, o.args ?? [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, WA_DATA: o.dataDir } });
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  let handler: (e: WaEvent) => Promise<void> | void = () => undefined;
  let n = 0;
  let closed = false;
  let broken = false; // a handler failed or the child is gone: no later event is handled or acked
  let chain = Promise.resolve();
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

  const write = (obj: unknown) => void child.stdin.write(`${JSON.stringify(obj)}\n`);
  const fail = (why: string) => {
    broken = true;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new WaError("closed", why));
    }
    pending.clear();
    if (!closed) o.onFatal(why);
  };
  child.once("exit", (code, sig) => fail(`wa exited (${sig ?? code})`));
  child.once("error", (err) => fail(`wa failed to start: ${err.message}`));
  child.stdin.on("error", () => undefined); // an exit is reported by "exit"

  const onLine = (line: string) => {
    let m: Wire;
    try {
      m = JSON.parse(line) as Wire; // as: wa speaks this protocol (wa/proto.go)
    } catch {
      return;
    }
    if (typeof m?.event === "string") {
      // Events are handled one at a time, in order; the ack follows the handler.
      const ev: WaEvent = { event: m.event, ...(m.seq !== undefined ? { seq: m.seq } : {}), ...(m.data ? { data: m.data } : {}) };
      chain = chain.then(async () => {
        if (broken) return;
        try {
          await handler(ev);
        } catch (err) {
          // Not acked: wa keeps it, and the restart this triggers makes WhatsApp deliver it again.
          return fail(`handling ${ev.event} failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
        }
        if (typeof ev.seq === "number" && DURABLE.has(ev.event)) write({ call: "ack", args: { seq: ev.seq } });
      });
      return;
    }
    const p = pending.get(String(m?.id));
    if (!p) return;
    pending.delete(String(m.id));
    clearTimeout(p.timer);
    if (m.ok) p.resolve(m.result ?? {});
    else p.reject(new WaError(String(m.error?.code ?? "error"), String(m.error?.message ?? "wa refused the call")));
  };
  void (async () => {
    for await (const line of createInterface({ input: child.stdout })) onLine(line);
  })();

  return {
    call<T>(call: WaCall, args: Record<string, unknown> = {}) {
      if (closed || child.exitCode !== null) return Promise.reject(new WaError("closed", "WhatsApp isn't connected"));
      const id = String(++n);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new WaError("timeout", `wa did not answer ${call} in time`));
        }, CALL_TIMEOUT_MS);
        timer.unref();
        pending.set(id, { resolve: (v) => resolve(v as T), reject, timer }); // as: the caller names the result type
        write({ id, call, args });
      });
    },
    onEvent(fn) {
      handler = fn;
    },
    async close() {
      closed = true;
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8_000).unref())]);
    },
  };
}
