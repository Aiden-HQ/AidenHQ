// The phone app's push helpers (Settings' Phone app card, Home): the board's worker (public/sw.js) and this browser's push
// subscription. iOS lets a page subscribe only from the tap itself, so the worker and the key are loaded before the tap
// (`preparePush`) and `subscribeHere` does nothing async before it asks for permission.
import { api } from "./api";
import type { PushDevice } from "./types";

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

/** What this browser is called in the device list. */
export function deviceLabel(): string {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS|Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  return `${standalone() ? "AidenHQ app" : b}${os ? ` on ${os}` : ""}`;
}

export interface Prepared { registration: ServiceWorkerRegistration; key: Uint8Array; devices: PushDevice[] }

/** Registers the worker and reads the module's public key and device list, ahead of the tap. */
export async function preparePush(): Promise<Prepared> {
  const [registration, list] = await Promise.all([navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready), api.push()]);
  const pad = "=".repeat((4 - (list.key.length % 4)) % 4);
  const raw = atob((list.key + pad).replace(/-/g, "+").replace(/_/g, "/"));
  // The saved id counts only while this browser still holds a live subscription (a reset permission drops it silently).
  if (hereId() && !(await registration.pushManager.getSubscription())) rememberHere(null);
  return { registration, key: Uint8Array.from(raw, (c) => c.charCodeAt(0)), devices: list.devices };
}

/** Run straight from the tap: permission, then this browser's subscription, then the board remembers it. */
export async function subscribeHere(p: Prepared): Promise<string> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notifications are blocked: allow them for this site in the browser's settings.");
  const sub = await p.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: p.key as BufferSource });
  const { id } = await api.pushAdd(sub.toJSON(), deviceLabel());
  rememberHere(id);
  return id;
}

export async function removeDevice(id: string): Promise<void> {
  await api.pushRemove(id);
  if (id === hereId()) {
    rememberHere(null);
    const reg = await navigator.serviceWorker?.getRegistration();
    // ignore: unsubscribing is best effort
    await (await reg?.pushManager.getSubscription())?.unsubscribe().catch(() => {});
  }
}

/** Home is open: what the phone was showing is read, so its notifications and the icon badge go. */
export async function clearDelivered(): Promise<void> {
  try {
    await navigator.clearAppBadge?.();
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const n of (await reg?.getNotifications()) ?? []) n.close();
  // ignore: closing notifications is best effort
  } catch {}
}
