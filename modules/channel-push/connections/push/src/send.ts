// channel-push as a transport of the owner's router (owner-channel): one message becomes one web-push to every enrolled
// device. A 404 or 410 from a push service means the device is gone: its subscription is deleted. No devices is `off`, so the
// router tries its next channel.
import webpush from "web-push";
import type { Kernel } from "./kernel.js";
import { build, type Message } from "./payload.js";
import type { Store, Subscription } from "./store.js";

export interface Vapid { publicKey: string; privateKey: string; subject: string }
/** One encrypted push to one subscription; the library's, replaced in tests by a fake push endpoint. */
export type Push = (sub: Subscription, body: string, o: { ttl: number; urgency: "high" | "normal" }) => Promise<unknown>;

export const TTL_SECONDS = 86400;
const PUSH_TIMEOUT_MS = 10_000; // each device, so one slow push service never holds the rest past the router's 30 s
export const webPush = (v: Vapid): Push => (sub, body, o) => webpush.sendNotification(sub, body, { vapidDetails: v, TTL: o.ttl, urgency: o.urgency, timeout: PUSH_TIMEOUT_MS });

/** The card as the kernel has it now, with its tokens kept from their first issue; no tokens when the kernel issued none (this channel may not decide it) or the card is no longer pending. */
async function cardOf(store: Store, kernel: Pick<Kernel, "card">, id: string) {
  const card = await kernel.card(id);
  const tokens = store.cardTokens(id) ?? card?.tokens;
  if (tokens && !store.cardTokens(id)) store.saveCardTokens(id, tokens);
  return { tokens, details: card ?? undefined };
}

export async function transportSend(store: Store, kernel: Pick<Kernel, "card">, push: Push, m: Message, log: (msg: string, f?: Record<string, unknown>) => void = () => {}): Promise<{ sent: boolean; off?: true }> {
  const subs = store.subscriptions();
  if (!subs.length) return { sent: false, off: true };
  const c = m.card ? await cardOf(store, kernel, m.card.id) : undefined;
  const payload = build(m, c?.tokens, c?.details);
  if (!payload) return { sent: false };
  const body = JSON.stringify(payload);
  const urgency = m.kind === "decision" || m.kind === "alert" ? "high" : "normal";
  // Every device at once: each answer is its own (a 404 or 410 deletes that device).
  const results = await Promise.all(subs.map(async ({ id, sub }) => {
    try {
      await push(sub, body, { ttl: TTL_SECONDS, urgency });
      store.markOk(id);
      return true;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) store.removeDevice(id);
      else log("push failed", { status, err: (err as Error).message });
      return false;
    }
  }));
  const sent = results.some(Boolean);
  return { sent };
}
