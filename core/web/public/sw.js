// The board's push worker. Plain JS, no cache: it only shows what the push channel sends and handles the taps.
// Every push shows a notification (a browser drops a subscription that receives pushes it doesn't show).

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  // ignore: a push with no JSON data shows the default
  } catch {}
  const actions = Array.isArray(p.actions) && p.actions.length && (self.Notification?.maxActions ?? 0) >= 2 ? p.actions : [];
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(p.title || "AidenHQ", {
        body: p.body || "",
        tag: p.tag,
        silent: Boolean(p.silent),
        icon: "/icon-192.png",
        data: { url: p.url || "/#/", tokens: p.tokens || {} },
        actions,
      });
      try {
        await navigator.setAppBadge?.(); // a plain dot: Home clears it once the owner has looked
      // ignore: a browser without badging shows no badge
      } catch {}
    })(),
  );
});

const open = async (url) => {
  const target = new URL(url, self.location.origin).href;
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
  const { url, tokens } = n.data || {};
  if (!event.action) {
    n.close();
    event.waitUntil(open(url || "/#/"));
    return;
  }
  // Approve or Reject: spend that button's token. Done closes the notification; anything else (a stale or decided card,
  // an ended session) opens the card.
  event.waitUntil(
    fetch("/api/push/decide", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-aidenhq-board": "1" },
      body: JSON.stringify({ token: tokens?.[event.action] }),
    }).then(
      (r) => (r.ok ? n.close() : open(url).then(() => n.close())),
      () => open(url).then(() => n.close()),
    ),
  );
});
