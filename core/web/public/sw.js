// The board's push worker. Plain JS, no cache: it only shows what the push channel sends and handles the taps.
// Every push shows a notification (a browser drops a subscription that receives pushes it doesn't show).
// A decision's Approve and Reject decide as this browser's paired device: its key, stored in IndexedDB when the Board
// turned notifications on (phone.ts), goes in a header, never in the address. The buttons show only where the browser
// shows two actions and the key is held; a refused tap (decided, changed, the device removed) opens the card instead.

const KEY = { db: "aidenhq-push", store: "device", name: "key" };
const deviceKey = () =>
  new Promise((resolve) => {
    try {
      const req = indexedDB.open(KEY.db, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(KEY.store);
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const get = db.transaction(KEY.store, "readonly").objectStore(KEY.store).get(KEY.name);
          get.onsuccess = () => (db.close(), resolve(typeof get.result === "string" ? get.result : null));
          get.onerror = () => (db.close(), resolve(null));
        } catch {
          db.close();
          resolve(null);
        }
      };
    // ignore: no IndexedDB means no key, so no buttons
    } catch {
      resolve(null);
    }
  });
const BUTTONS = [
  { action: "approve", title: "Approve" },
  { action: "reject", title: "Reject" },
];
const decisionOf = (p) => (p && typeof p.id === "string" && typeof p.digest === "string" ? { id: p.id, digest: p.digest } : null);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  // ignore: a push with no JSON data shows the default
  } catch {}
  const decision = decisionOf(p.decision);
  event.waitUntil(
    (async () => {
      // The buttons are the worker's own: a push names only the decision, never what a button says or does.
      const actions = decision && (self.Notification?.maxActions ?? 0) >= 2 && (await deviceKey()) ? BUTTONS : [];
      // A notification with the buttons carries the worker's own headline too: the kernel checks the body it shows.
      await self.registration.showNotification(actions.length ? "Approval needed" : p.title || "AidenHQ", {
        body: p.body || "",
        tag: p.tag,
        silent: Boolean(p.silent),
        icon: "/icon-192.png",
        data: { url: p.url || "/#/", decision: actions.length ? decision : null },
        actions,
      });
      try {
        await navigator.setAppBadge?.(); // a plain dot: Home clears it once the owner has looked
      // ignore: a browser without badging shows no badge
      } catch {}
    })(),
  );
});

// Only this Board's own pages open: a payload's address is never another site.
const open = async (url) => {
  const asked = new URL(url, self.location.origin);
  const target = asked.origin === self.location.origin ? asked.href : new URL("/#/", self.location.origin).href;
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const here = all.find((c) => new URL(c.url).origin === self.location.origin);
  if (here) {
    await here.focus();
    return here.navigate(target).catch(() => self.clients.openWindow(target));
  }
  return self.clients.openWindow(target);
};

self.addEventListener("notificationclick", (event) => {
  const n = event.notification;
  const { url, decision } = n.data || {};
  const d = decisionOf(decision);
  if (!d || (event.action !== "approve" && event.action !== "reject")) {
    n.close();
    event.waitUntil(open(url || "/#/"));
    return;
  }
  // Approve or Reject: exactly the revision this notification showed, decided once. Done closes the notification;
  // anything else opens the card, which shows how it stands.
  event.waitUntil(
    (async () => {
      const key = await deviceKey();
      const ok =
        key &&
        (await fetch(`/api/decisions/${encodeURIComponent(d.id)}`, {
          method: "POST",
          credentials: "omit",
          headers: { "content-type": "application/json", "x-aidenhq-device": key },
          // The text it was made under: the kernel decides only beneath its own words for this decision.
          body: JSON.stringify({ digest: d.digest, decision: event.action, shown: n.body }),
        }).then(
          (r) => r.ok,
          () => false,
        ));
      n.close();
      if (!ok) await open(url || "/#/");
    })(),
  );
});
