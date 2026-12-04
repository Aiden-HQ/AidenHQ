// channel-push: the owner's phone and desktop notifications (Web Push). A transport of the owner's router (owner-channel):
// the kernel sends it one owner message at a time (POST /transport/send); an approval card arrives with its id, this channel
// fetches its decision tokens, and the notification carries Approve and Reject. The board (and only the board, with its bearer)
// enrols devices and spends a token (/devices, /decide): this service holds the subscriptions, the board holds nothing.
import { createServer } from "node:http";
import { channelClient } from "@aidenhq/sdk/channel-client";
import { kernelClient } from "@aidenhq/sdk/kernel-client";
import { bearer, env, json, readJson, serviceLog } from "@aidenhq/sdk/service-kit";
import { transportSend, webPush } from "./send.js";
import { openStore, type Subscription } from "./store.js";
import { loadVapid, vapidSubject } from "./vapid.js";

const log = serviceLog("channel-push", ["token"]);

const port = Number(process.env.PORT ?? 8089);
const inboundToken = env("CHANNEL_TOKEN");
const boardToken = env("PAIR_TOKEN");
if (!inboundToken || !boardToken) throw new Error("CHANNEL_TOKEN(_FILE) and PAIR_TOKEN(_FILE) are required");
// The router gives a transport 30 s, so a card fetch stops at 5. The owner policy: a failed fetch throws and the router tries its next channel.
const kernel = kernelClient(process.env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130", inboundToken, { timeoutMs: 5_000 });
const cards = channelClient(kernel, { connection: "push", retry: "owner", warn: (msg, f) => log.warn(f, msg) });
const store = openStore(process.env.PUSH_DB ?? "/data/push.sqlite");
const vapid = loadVapid(process.env.VAPID_FILE ?? "/data/vapid.json", vapidSubject(env("OWNER_EMAIL"), env("BOARD_LAN_URL")));
const push = webPush(vapid);

const asSubscription = (s: any): Subscription | null =>
  typeof s?.endpoint === "string" && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 2048 && typeof s.keys?.p256dh === "string" && typeof s.keys?.auth === "string"
    ? { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } } : null;

const http = createServer(async (req, res) => {
  let url: URL;
  try { url = new URL(req.url ?? "/", "http://localhost"); } catch { return void res.writeHead(400).end(); }
  const path = url.pathname;
  try {
    if (path === "/healthz") return json(res, 200, { ok: true, channels: { push: store.devices().length > 0 } });
    if (path === "/pair" && req.method === "GET") { const d = store.devices(); return json(res, 200, { paired: d.length > 0, paired_at: d.at(-1)?.created ?? null }); }
    if (path === "/transport/send") {
      if (!bearer(req, inboundToken)) return void res.writeHead(401).end();
      if (req.method !== "POST") return void res.writeHead(405).end();
      const m = (await readJson(req, 64_000)) ?? {};
      if (typeof m.text !== "string" || typeof m.kind !== "string") return json(res, 400, { error: "send {kind, text, head?, card?}" });
      return json(res, 200, await transportSend(store, cards, push, m, (msg, f) => log.warn(f, msg)));
    }
    if (path === "/devices" || path === "/decide" || path.startsWith("/devices/")) {
      if (!bearer(req, boardToken)) return void res.writeHead(401).end();
      if (path === "/devices" && req.method === "GET") return json(res, 200, { key: vapid.publicKey, devices: store.devices() });
      if (path === "/devices" && req.method === "POST") {
        const b = (await readJson(req, 64_000)) ?? {};
        const sub = asSubscription(b.subscription);
        if (!sub) return json(res, 400, { error: "send {subscription: {endpoint, keys: {p256dh, auth}}, label}" });
        return json(res, 200, { id: store.addDevice(sub, String(b.label ?? "").slice(0, 60) || "Phone") });
      }
      if (path.startsWith("/devices/") && req.method === "DELETE") return store.removeDevice(decodeURIComponent(path.slice(9))) ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such device" });
      if (path === "/decide" && req.method === "POST") {
        const b = (await readJson(req, 64_000)) ?? {};
        if (typeof b.token !== "string" || !b.token) return json(res, 400, { error: "send {token}" });
        const r = await kernel.raw("POST", "/v1/channel/decide", { token: b.token, sender: "push" });
        return json(res, r.status, r.json);
      }
      return void res.writeHead(405).end();
    }
    return void res.writeHead(404).end();
  } catch (err) {
    const status = (err as { status?: number }).status ?? (err instanceof SyntaxError ? 400 : 500);
    if (status >= 500) log.error({ err: (err as Error).message, path }, "request failed");
    if (!res.headersSent) res.writeHead(status).end();
  }
});

http.listen(port, "0.0.0.0", () => log.info({ port }, "channel-push listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => http.close(() => process.exit(0)));
