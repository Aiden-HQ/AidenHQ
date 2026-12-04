// A 404 or 410 from a push service means the device is gone: its subscription is deleted. No devices is `off`, so the router tries its next channel.
import webpush from "web-push";
import type { Card } from "@aidenhq/sdk/channel-client";
import { build, type Message } from "./payload.js";
import type { Store, Subscription } from "./store.js";

/** The kernel's card, which also carries the target and full request a generic write shows beside Approve (the SDK's Card type omits them). */
export type CardKernel = { card: (id: string) => Promise<(Partial<Card> & { target?: string; details?: string }) | null> };

export interface Vapid { publicKey: string; privateKey: string; subject: string }
export type Push = (sub: Subscription, body: string, o: { ttl: number; urgency: "high" | "normal" }) => Promise<unknown>;

export const TTL_SECONDS = 86400;
const PUSH_TIMEOUT_MS = 10_000; // each device, so one slow push service never holds the rest past the router's 30 s
export const webPush = (v: Vapid): Push => (sub, body, o) => webpush.sendNotification(sub, body, { vapidDetails: v, TTL: o.ttl, urgency: o.urgency, timeout: PUSH_TIMEOUT_MS });

/** Each read re-mints the card's tokens: the earlier pair stops working. */
async function cardOf(kernel: CardKernel, id: string) {
  const card = await kernel.card(id);
  return { tokens: card?.tokens, details: card ?? undefined };
}

export async function transportSend(store: Store, kernel: CardKernel, push: Push, m: Message, log: (msg: string, f?: Record<string, unknown>) => void = () => {}): Promise<{ sent: boolean; off?: true }> {
  const subs = store.subscriptions();
  if (!subs.length) return { sent: false, off: true };
  const c = m.card ? await cardOf(kernel, m.card.id) : undefined;
  const payload = build(m, c?.tokens, c?.details);
  if (!payload) return { sent: false };
  const body = JSON.stringify(payload);
  const urgency = m.kind === "decision" || m.kind === "alert" ? "high" : "normal";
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
