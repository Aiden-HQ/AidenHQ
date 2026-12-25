import type { ServerWebSocket, WebSocketHandler } from "bun";
import { log } from "../kinds/index.ts";
import { singleFlight } from "../proc/index.ts";

// The listener's one WebSocket relay: the browser's socket on one side, a private service's on the other, frames passed
// through unread. Each side stops being read while the other's queue is full, a queue that does not drain closes both, and
// either side closing closes the other. Who may open one is the caller's to decide (`Relay`); nothing of the browser's
// request (cookie, header) reaches the private side.

export type Relay = {
  // The private side's address (`ws://…`) and the only headers it is sent.
  url: string;
  headers: Record<string, string>;
  // Asked every `checkMs`: false (signed out, expired, the module turned off) closes both sides.
  alive(): Promise<boolean>;
};
export type RelayLimits = {
  // Sockets open at once; one more closes the oldest.
  sockets: number;
  // The largest frame the browser may send, and the service.
  fromBrowser: number;
  fromService: number;
  // A side stops being read above `high` queued bytes and is read again below `low`; past `hard` both close.
  high: number;
  low: number;
  hard: number;
  // How long a queue may stay full, or the service take to answer the handshake.
  stallMs: number;
  checkMs: number;
};
const MiB = 1024 * 1024;
export const RELAY_LIMITS: RelayLimits = { sockets: 8, fromBrowser: MiB, fromService: 16 * MiB, high: 4 * MiB, low: MiB, hard: 32 * MiB, stallMs: 30_000, checkMs: 5_000 };

// Close codes the page reads: 4001 the session or the module ended, 1013 try again.
const ENDED = 4001;
const TOO_BIG = 1009;
const INTERNAL = 1011;
const TRY_AGAIN = 1013;
// The reserved codes (1004-1006, 1015) can't go on the wire.
const sendable = (code: number) => ((code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999) ? code : INTERNAL);

export type RelayData = { relay: Relay; session?: Session };
type Session = { fromBrowser(data: string | Buffer): void; drained(): void; end(code: number, reason: string): void };

function open(down: ServerWebSocket<RelayData>, o: RelayLimits, gone: () => void): Session {
  const { relay } = down.data;
  // Bun's client, whose headers, pause and resume the DOM's type of the global hides.
  const up: Bun.WebSocket = Reflect.construct(WebSocket, [relay.url, { headers: relay.headers }]);
  up.binaryType = "arraybuffer";
  // What the browser said before the service answered, held to `high`.
  let early: (string | Buffer)[] = [];
  let earlyBytes = 0;
  let done = false;
  // When each direction's queue filled; undefined while it flows.
  let toBrowserFull: number | undefined;
  let toServiceFull: number | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const opened = Date.now();

  const end = (code: number, reason: string) => {
    if (done) return;
    done = true;
    clearInterval(timer);
    clearTimeout(drainTimer);
    early = [];
    // A side left paused would never read the other's close frame.
    up.resume();
    down.resume();
    up.close(1000);
    down.close(sendable(code), reason.slice(0, 100));
    gone();
  };

  const check = singleFlight(async () => {
    if (!(await relay.alive().catch(() => false))) return end(ENDED, "ended");
    const stuck = (since: number | undefined) => since !== undefined && Date.now() - since >= o.stallMs;
    if (stuck(toBrowserFull) || stuck(toServiceFull) || (up.readyState === WebSocket.CONNECTING && Date.now() - opened >= o.stallMs)) end(TRY_AGAIN, "stalled");
  });
  const timer = setInterval(() => void check.run(), o.checkMs);

  // The client socket has no drain event: its queue is looked at until it is short again.
  const awaitService = () => {
    drainTimer = setTimeout(() => {
      if (done) return;
      if (up.bufferedAmount > o.low) return awaitService();
      toServiceFull = undefined;
      down.resume();
    }, 20);
  };
  const toService = (data: string | Buffer) => {
    up.send(data);
    if (up.bufferedAmount > o.hard) return end(TRY_AGAIN, "slow");
    if (toServiceFull === undefined && up.bufferedAmount > o.high) {
      toServiceFull = Date.now();
      down.pause();
      awaitService();
    }
  };

  up.addEventListener("open", () => {
    for (const d of early) toService(d);
    early = [];
  });
  up.addEventListener("message", (e) => {
    if (done) return;
    const data: unknown = e.data;
    const frame = typeof data === "string" || data instanceof ArrayBuffer ? data : undefined;
    if (frame === undefined) return end(INTERNAL, "unreadable frame");
    if ((typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength) > o.fromService) return end(TOO_BIG, "frame too large");
    down.send(frame);
    if (toBrowserFull === undefined && down.getBufferedAmount() > o.high) {
      toBrowserFull = Date.now();
      up.pause();
    }
  });
  up.addEventListener("close", (e) => end(e.code, e.reason));
  // Always followed by `close`, which ends both.
  up.addEventListener("error", () => log("error", "http", "a relayed service's socket failed", new URL(relay.url).host));

  return {
    fromBrowser(data) {
      if (done) return;
      if (up.readyState === WebSocket.OPEN && !early.length) return toService(data);
      earlyBytes += data.length;
      if (earlyBytes > o.high) return end(TOO_BIG, "too much before the service answered");
      // Copied: Bun may reuse the incoming buffer after this handler returns.
      early.push(typeof data === "string" ? data : Buffer.from(data));
    },
    drained() {
      if (done || toBrowserFull === undefined || down.getBufferedAmount() > o.low) return;
      toBrowserFull = undefined;
      up.resume();
    },
    end,
  };
}

/** The `websocket` handlers of the listener, for sockets upgraded with a `Relay` in their data. */
export function relaySockets(o: RelayLimits): WebSocketHandler<RelayData> {
  const live = new Set<ServerWebSocket<RelayData>>();
  return {
    maxPayloadLength: o.fromBrowser,
    backpressureLimit: o.hard,
    closeOnBackpressureLimit: true,
    perMessageDeflate: false,
    open(down) {
      for (const oldest of live) {
        if (live.size < o.sockets) break;
        live.delete(oldest);
        oldest.data.session?.end(TRY_AGAIN, "too many open");
      }
      live.add(down);
      down.data.session = open(down, o, () => live.delete(down));
    },
    message(down, data) {
      down.data.session?.fromBrowser(data);
    },
    drain(down) {
      down.data.session?.drained();
    },
    close(down) {
      down.data.session?.end(1000, "");
      live.delete(down);
    },
  };
}
