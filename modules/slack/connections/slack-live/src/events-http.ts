// Slack's events over signed HTTP (`slack_events: http`): one URL takes the Events API, the slash command and interactivity, and
// hands each to the same per-envelope body Socket Mode runs (socket.ts handleEnvelope). Slack gets its 200 only when that body
// acknowledged, which it does after the event is durably stored; anything else is a 500 and Slack retries. No timer.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, RequestListener } from "node:http";

export const MAX_BODY = 1_000_000;
export const TOLERANCE_S = 300;

export type Envelope = { type: string; body: unknown; ack: () => Promise<void> };

export interface EventsHttp {
  signingSecret: () => string;
  /** The envelope's body: it calls `ack()` once the event is durable (or needs no more care), and a failure leaves it unacked. */
  handle: (msg: Envelope) => Promise<void>;
  /** Whether this payload is for this instance's app and an installation it knows: false is a 403, a throw a 500 (Slack retries). */
  accept?: (body: Record<string, unknown>) => Promise<boolean>;
  now?: () => number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}

const read = async (req: IncomingMessage): Promise<Buffer | undefined> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
};

/** Slack's `v0` signature over the raw bytes, with a timestamp inside TOLERANCE_S. */
export function verified(secret: string, raw: Buffer, headers: IncomingMessage["headers"], nowMs: number): boolean {
  const ts = String(headers["x-slack-request-timestamp"] ?? "");
  const sig = String(headers["x-slack-signature"] ?? "");
  if (!secret || !/^\d{1,12}$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > TOLERANCE_S) return false;
  const want = Buffer.from(`v0=${createHmac("sha256", secret).update(`v0:${ts}:`).update(raw).digest("hex")}`);
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function slackEvents(o: EventsHttp): RequestListener {
  const now = o.now ?? Date.now;
  return async (req, res) => {
    const end = (status: number, body = "", type = "text/plain") => { if (!res.headersSent) res.writeHead(status, { "content-type": type }).end(body); };
    if (req.method !== "POST") return end(405);
    // ignore: a failed read reads as none
    const raw = await read(req).catch(() => undefined);
    if (!raw) return end(413);
    // The signature comes first, over the bytes as sent: nothing is parsed, not even Slack's own URL check, before it holds.
    if (!verified(o.signingSecret(), raw, req.headers, now())) return end(401);
    const text = raw.toString("utf8");
    let msg: { type: string; body: Record<string, unknown> } | undefined;
    try {
      if (String(req.headers["content-type"] ?? "").startsWith("application/json")) {
        const b = JSON.parse(text) as Record<string, unknown>;
        if (b.type === "url_verification" && typeof b.challenge === "string") return end(200, b.challenge);
        if (b.type === "event_callback") msg = { type: "events_api", body: b };
      } else {
        const form = new URLSearchParams(text);
        if (form.has("command")) msg = { type: "slash_commands", body: Object.fromEntries(form) };
        else if (form.has("payload")) msg = { type: "interactive", body: JSON.parse(form.get("payload")!) as Record<string, unknown> };
      }
    } catch {
      return end(400);
    }
    if (!msg) return end(400);
    try {
      if (o.accept && !(await o.accept(msg.body))) return end(403);
      let acked = false;
      // The 200 is written the moment the body acknowledges: a slash command acks and then goes on to answer through its response_url.
      const ack = async () => { acked = true; end(200); };
      await o.handle({ ...msg, ack });
      // Returned without acknowledging: the body failed to store the event (it logged why), so Slack must send it again.
      if (!acked) end(500);
    } catch (err) {
      o.log?.("slack event failed; not acking so Slack retries", { err: String((err as Error).message).slice(0, 200) });
      end(500);
    }
  };
}
