// channel-push: the owner's phone and desktop notifications (Web Push). A transport of the owner's router (owner-channel):
// the kernel sends it one owner message at a time (POST /transport/send); an approval card arrives with its id, this channel
// fetches its decision tokens, and the notification carries Approve and Reject. The board (and only the board, with its bearer)
// enrols devices and spends a token (/devices, /decide): this service holds the subscriptions, the board holds nothing.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import pino from "pino";
import { kernelClient } from "./kernel.js";
import { transportSend, webPush } from "./send.js";
import { openStore, type Subscription } from "./store.js";
import { loadVapid, vapidSubject } from "./vapid.js";

const log = pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: "channel-push" }, redact: ["authorization", "*.authorization", "token", "*.token"] });
const env = (name: string): string => {
  const file = process.env[`${name}_FILE`];
  return (file ? readFileSync(file, "utf8") : (process.env[name] ?? "")).trim();
};

const port = Number(process.env.PORT ?? 8089);
// Its own token at the kernel (and the kernel's bearer on /transport/send); the board's bearer (the setup flow's pair token) on /devices and /decide.
const inboundToken = env("CHANNEL_TOKEN");
const boardToken = env("PAIR_TOKEN");
if (!inboundToken || !boardToken) throw new Error("CHANNEL_TOKEN(_FILE) and PAIR_TOKEN(_FILE) are required");
const kernel = kernelClient(process.env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130", inboundToken);
const store = openStore(process.env.PUSH_DB ?? "/data/push.sqlite");
const vapid = loadVapid(process.env.VAPID_FILE ?? "/data/vapid.json", vapidSubject(env("OWNER_EMAIL"), env("BOARD_LAN_URL")));
const push = webPush(vapid);

const authorized = (req: IncomingMessage, token: string): boolean => {
  const presented = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(token);
  return expected.length > 0 && presented.length === expected.length && timingSafeEqual(presented, expected);
};
const json = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const readJson = async (req: IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) { if ((n += (c as Buffer).length) > 64_000) throw Object.assign(new Error("too large"), { status: 413 }); chunks.push(c as Buffer); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
};
/** A push subscription as a browser makes it: an https endpoint and the two keys. */
const asSubscription = (s: any): Subscription | null =>
  typeof s?.endpoint === "string" && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 2048 && typeof s.keys?.p256dh === "string" && typeof s.keys?.auth === "string"
    ? { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } } : null;

const http = createServer(async (req, res) => {
  let url: URL;
  try { url = new URL(req.url ?? "/", "http://localhost"); } catch { return void res.writeHead(400).end(); }
  const path = url.pathname;
  try {
    if (path === "/healthz") return json(res, 200, { ok: true, channels: { push: store.devices().length > 0 } });
    // The board's setup flow reads whether a device is enrolled (no secret in it, like /healthz).
    if (path === "/pair" && req.method === "GET") { const d = store.devices(); return json(res, 200, { paired: d.length > 0, paired_at: d.at(-1)?.created ?? null }); }
    if (path === "/transport/send") {
      if (!authorized(req, inboundToken)) return void res.writeHead(401).end();
      if (req.method !== "POST") return void res.writeHead(405).end();
      const m = await readJson(req);
      if (typeof m.text !== "string" || typeof m.kind !== "string") return json(res, 400, { error: "send {kind, text, head?, card?}" });
      return json(res, 200, await transportSend(store, kernel, push, m, (msg, f) => log.warn(f, msg)));
    }
    if (path === "/devices" || path === "/decide" || path.startsWith("/devices/")) {
      if (!authorized(req, boardToken)) return void res.writeHead(401).end();
      if (path === "/devices" && req.method === "GET") return json(res, 200, { key: vapid.publicKey, devices: store.devices() });
      if (path === "/devices" && req.method === "POST") {
        const b = await readJson(req);
        const sub = asSubscription(b.subscription);
        if (!sub) return json(res, 400, { error: "send {subscription: {endpoint, keys: {p256dh, auth}}, label}" });
        return json(res, 200, { id: store.addDevice(sub, String(b.label ?? "").slice(0, 60) || "Phone") });
      }
      if (path.startsWith("/devices/") && req.method === "DELETE") return store.removeDevice(decodeURIComponent(path.slice(9))) ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such device" });
      if (path === "/decide" && req.method === "POST") {
        const b = await readJson(req);
        if (typeof b.token !== "string" || !b.token) return json(res, 400, { error: "send {token}" });
        const r = await kernel.decide(b.token);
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
