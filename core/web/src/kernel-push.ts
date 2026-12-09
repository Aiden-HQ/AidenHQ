// The phones and desktops that get notifications, and the owner's test of a notice channel, on the kernel's Board API (push.ts).
import { kernel, path, type C, type In, type Of } from "./kernel";

export type PushDevice = Of<typeof C.PushDevice>;
export type NotifyTestResult = Of<typeof C.NotifyTestResult>;

export const pushApi = {
  /** The public key a browser subscribes against (made on first use) and the enrolled devices, with their last good delivery. */
  list: () => kernel.get<Of<typeof C.PushList>>("/api/push"),
  /** A browser's `PushSubscription.toJSON()` and the name it goes by; enrolling the same browser again keeps one device. */
  /** `rekey`: a new device key for this listed device only (never enrolls one removed meanwhile). */
  add: (subscription: PushSubscriptionJSON, label: string, rekey?: string) => {
    const { endpoint, keys } = subscription;
    if (!endpoint || !keys?.p256dh || !keys.auth) throw new Error("this browser gave no usable push subscription");
    return kernel.post<Of<typeof C.PushAdded>>("/api/push", { subscription: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }, label, ...(rekey ? { rekey } : {}) } satisfies In<typeof C.PushAdd>);
  },
  rename: (id: string, label: string) => kernel.patch<Of<typeof C.Ok>>(path`/api/push/${id}`, { label } satisfies In<typeof C.PushRename>),
  remove: (id: string) => kernel.del<Of<typeof C.Ok>>(path`/api/push/${id}`),
  /** Every installed notice transport and whether it can send now. */
  channels: () => kernel.get<Of<typeof C.NotifyChannels>>("/api/notify/channels"),
  /** One fixed test message through one channel alone (the channel's module name), and what it answered. */
  test: (transport: string) => kernel.post<NotifyTestResult>("/api/notify/test", { transport } satisfies In<typeof C.NotifyTestInput>),
};
