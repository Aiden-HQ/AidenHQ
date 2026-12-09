// The phone app's push helpers (Settings' Phone app card, Home): the board's worker (public/sw.js) and this browser's push
// subscription. iOS lets a page subscribe only from the tap itself, so the worker and the key are loaded before the tap
// (`preparePush`) and `subscribeHere` does nothing async before it asks for permission. Enrolling returns this browser's
// paired-device key, kept in IndexedDB where the worker reads it for Approve and Reject (public/sw.js, same names).
import { pushApi, type PushDevice } from "./kernel-push";

const HERE = "aidenhq.push-device";

export type Platform = "ios" | "android" | "desktop";
export const platformOf = (): Platform => (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ? "ios" : /Android/.test(navigator.userAgent) ? "android" : "desktop");
/** Opened from the Home Screen (the installed app), not in a browser tab. */
export const standalone = () => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
export const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** The device id the board last enrolled in this browser (best effort: storage may be unavailable). */
export const hereId = () => {
  try {
    return localStorage.getItem(HERE);
  } catch {
    return null;
  }
};
const rememberHere = (id: string | null) => {
  try {
    if (id) localStorage.setItem(HERE, id);
    else localStorage.removeItem(HERE);
  // ignore: no storage: the id isn't remembered
  } catch {}
};

const KEY = { db: "aidenhq-push", store: "device", name: "key" } as const;
/** This browser's paired-device key, as the worker reads it: one value in IndexedDB (`null` clears it). */
function keyStore(write?: string | null): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(KEY.db, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(KEY.store);
    req.onerror = () => reject(req.error ?? new Error("this browser can't store the device key"));
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(KEY.store, write === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore(KEY.store);
      const op = write === undefined ? store.get(KEY.name) : write === null ? store.delete(KEY.name) : store.put(write, KEY.name);
      tx.oncomplete = () => (db.close(), resolve(write === undefined ? (typeof op.result === "string" ? op.result : null) : (write ?? null)));
      tx.onerror = () => (db.close(), reject(tx.error ?? new Error("this browser can't store the device key")));
    };
  });
}
const keyHere = () => keyStore().catch(() => null);

// One enrolment at a time across this browser's tabs: each one revokes the key before it, so two at once could leave the
// older key stored.
const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => (navigator.locks ? navigator.locks.request("aidenhq.push-key", fn) : fn());

/** Enrolls this subscription and keeps the device key the worker decides with. */
const enroll = (sub: PushSubscription, label: string): Promise<string> =>
  oneAtATime(async () => {
    const { id, key } = await pushApi.add(sub.toJSON(), label);
    rememberHere(id);
    // ignore: the device is enrolled and gets notifications. Without its new key stored, the old one (now revoked) is
    // cleared so they come without the buttons, and the next Board start gives it a key (keepDeviceKey)
    await keyStore(key).catch(() => keyStore(null).catch(() => {}));
    return id;
  });

/**
 * The owner's Board opened here: a device enrolled in this browser that holds no key (enrolled before device keys, or its
 * storage cleared) gets one now, under its own name, so its notifications carry Approve and Reject. A device removed
 * elsewhere is no longer listed and stays removed.
 */
export async function keepDeviceKey(): Promise<void> {
  const here = hereId();
  if (!here || !pushSupported() || (await keyHere())) return;
  const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  if (!sub) return;
  await oneAtATime(async () => {
    // Another tab may have given it a key meanwhile.
    if (await keyHere()) return;
    const listed = (await pushApi.list()).devices.find((d) => d.id === here);
    if (!listed) return;
    const { key } = await pushApi.add(sub.toJSON(), listed.label || deviceLabel(), listed.id);
    await keyStore(key);
  });
}

/** What this browser is called in the device list. */
function deviceLabel(): string {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS|Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return `${standalone() ? "AidenHQ app" : b}${os ? ` on ${os}` : ""}`;
}

export interface Prepared { registration: ServiceWorkerRegistration; key: Uint8Array; devices: PushDevice[] }

/** Registers the worker and reads the module's public key and device list, ahead of the tap. */
export async function preparePush(): Promise<Prepared> {
  const [registration, list] = await Promise.all([navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready), pushApi.list()]);
  const pad = "=".repeat((4 - (list.key.length % 4)) % 4);
  const raw = atob((list.key + pad).replace(/-/g, "+").replace(/_/g, "/"));
  // The saved id counts only while this browser still holds a live subscription (a reset permission drops it silently).
  if (hereId() && !(await registration.pushManager.getSubscription())) rememberHere(null);
  // ignore: without a key the device keeps getting notifications, only without the buttons; the next visit tries again
  await keepDeviceKey().catch(() => {});
  return { registration, key: Uint8Array.from(raw, (c) => c.charCodeAt(0)), devices: list.devices };
}

/** Run straight from the tap: permission, then this browser's subscription, then the board remembers it. */
export async function subscribeHere(p: Prepared): Promise<string> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notifications are blocked: allow them for this site in the browser's settings.");
  const sub = await p.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: p.key as BufferSource });
  return enroll(sub, deviceLabel());
}

/** Home is open: what the phone was showing is read, so its notifications and the icon badge go (public/sw.js sets the badge). */
export async function clearDelivered(): Promise<void> {
  try {
    await navigator.clearAppBadge?.();
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const n of (await reg?.getNotifications()) ?? []) n.close();
  // ignore: closing notifications is best effort
  } catch {}
}

export async function removeDevice(id: string): Promise<void> {
  await pushApi.remove(id);
  if (id === hereId()) {
    rememberHere(null);
    // ignore: the key is revoked with the device; clearing the copy is tidiness
    await keyStore(null).catch(() => {});
    const reg = await navigator.serviceWorker?.getRegistration();
    // ignore: unsubscribing is best effort
    await (await reg?.pushManager.getSubscription())?.unsubscribe().catch(() => {});
  }
}

