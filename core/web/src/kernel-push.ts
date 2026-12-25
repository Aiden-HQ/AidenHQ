// The phones and desktops that get notifications, and the owner's test of a notice channel, on the kernel's Board API (push.ts).
import { api, type C, type Of, type Output } from "./kernel";

export type PushDevice = Of<typeof C.PushDevice>;
export type NotifyTestResult = Output<"POST /api/notify/test">;

export const pushApi = {
  /** The public key a browser subscribes against (made on first use) and the enrolled devices, with their last good delivery. */
  list: () => api("GET /api/push"),
  /** A browser's `PushSubscription.toJSON()` and the name it goes by; enrolling the same browser again keeps one device. */
  /** `rekey`: a new device key for this listed device only (never enrolls one removed meanwhile). */
  add: (subscription: PushSubscriptionJSON, label: string, rekey?: string) => {
    const { endpoint, keys } = subscription;
    if (!endpoint || !keys?.p256dh || !keys.auth) throw new Error("this browser gave no usable push subscription");
    return api("POST /api/push", { input: { subscription: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }, label, ...(rekey ? { rekey } : {}) } });
  },
  rename: (id: string, label: string) => api("PATCH /api/push/:id", { params: { id }, input: { label } }),
  remove: (id: string) => api("DELETE /api/push/:id", { params: { id } }),
  /** Every installed notice transport and whether it can send now. */
  channels: () => api("GET /api/notify/channels"),
  /** One fixed test message through one channel alone (the channel's module name), and what it answered. */
  test: (transport: string) => api("POST /api/notify/test", { input: { transport } }),
};
