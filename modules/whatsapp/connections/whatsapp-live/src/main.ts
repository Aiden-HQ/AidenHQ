// whatsapp-live: the user's own WhatsApp account as a linked device, the only client of it (the Go child `wa`). It serves the
// board's QR or phone-code sign-in (/auth/*), keeps src_whatsapp current and sends routines' events (ingest.ts), runs the chat
// with Aiden as a channel of the owner's router (/transport/send, channel.ts), serves the agent tools (/mcp), the summon calls
// and the whatsapp.send executor. Not signed in, it still starts and stays idle (modules/AGENTS.md); a dead `wa` exits the
// service and the container restarts.
import { timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import pino from "pino";
import { AuthInputError, createAuth, sessionExists } from "./auth.js";
import { createChannel, type Message } from "./channel.js";
import { aliases, exclusions } from "./filter.js";
import { createIngest, type Ingest } from "./ingest.js";
import { createKernel } from "./kernel.js";
import { buildServer } from "./mcp.js";
import { sender } from "./send.js";
import { createSummon } from "./summon.js";
import { openStore } from "./store.js";
import { openWa } from "./wa.js";
import { kernelJwks, verifyCaller } from "@aidenhq/sdk/caller";
import { serveExecutor } from "./aidenhq-sdk/executor.js";
import { SourceStore } from "@aidenhq/sdk/source-store";
import { purge } from "./sources.js";

const log = pino({ level: process.env.LOG_LEVEL ?? "info", base: { svc: "whatsapp-live" }, redact: ["authorization", "*.authorization"] });
// Secrets come from NAME_FILE (a compose secret) or NAME, read when needed.
const env = (name: string): string => {
  const file = process.env[`${name}_FILE`];
  try {
    return (file ? readFileSync(file, "utf8") : (process.env[name] ?? "")).trim();
  } catch {
    return "";
  }
};
const kernelUrl = (process.env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130").replace(/\/$/, "");
const dataDir = process.env.WHATSAPP_DATA_DIR ?? "/data";
const port = Number(process.env.PORT ?? 8090);
const serviceKey = env("MCP_BEARER_TOKEN");
const authToken = env("AUTH_TOKEN");
const moduleToken = env("MODULE_TOKEN"); // its own token at the kernel, and the kernel's bearer on /transport/send
if (!serviceKey) log.warn("MCP_BEARER_TOKEN not set: tools and the executor answer 401");

mkdirSync(`${dataDir}/wa`, { recursive: true });
const store = openStore(`${dataDir}/whatsapp-live.sqlite`);
const kernel = createKernel({ url: kernelUrl, token: moduleToken, log });
const names = aliases(store);
const settings = {
  exclude: exclusions((process.env.WHATSAPP_EXCLUDE_CHATS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[0-9]{5,20}(-[0-9]{5,20})?(@(s\.whatsapp\.net|lid|g\.us))?$/.test(s)), names.canon),
  backfillDays: 30,
};

let ingest!: Ingest;
const auth = createAuth({
  open: () => openWa({ bin: process.env.WA_BIN ?? "/usr/local/bin/wa", dataDir: `${dataDir}/wa`, onFatal: (why) => { log.error({ why }, "wa is gone; exiting for a restart"); process.exit(1); } }),
  hasSession: () => sessionExists(dataDir),
  dispatch: (e) => ingest.handle(e),
  quiesce: () => ingest.stop(),
  onPaired: () => channel.ensureChat(),
  purgeWarehouse: async () => {
    const wh = SourceStore.fromEnv("whatsapp");
    if (wh) await purge(wh);
  },
  store, dataDir, kernel, log,
});
const channel = createChannel({ store, kernel, wa: auth.wa, aliases: names, me: auth.me, log });
ingest = createIngest({ wa: auth.wa, store, aliases: names, me: auth.me, settings, inbound: (m, aiden) => channel.inbound(m, aiden), log });
ingest.startDrains({ warehouse: SourceStore.fromEnv("whatsapp"), kernel, owner: (p) => channel.deliver(p) });
auth.setProgress((): string | undefined => ingest.historyLine());
void auth.resume();

// The executor of the whatsapp.* write kinds, made on first use (the kernel calls it with the service key).
let executor: ReturnType<typeof serveExecutor> | undefined;
let send: ReturnType<typeof sender> | undefined;
const senderOnce = () => (send ??= sender({ wa: auth.wa, store, aliases: names, excluded: settings.exclude }));
const executorFor = () => (executor ??= serveExecutor(senderOnce(), { key: serviceKey, kernelUrl, log: (msg, f) => log.warn(f ?? {}, msg) }));
// The summon contract's three calls (module.yaml summon:), made by the kernel with the same service key.
const summon = createSummon({ wa: auth.wa, store, aliases: names, settings, run: (rec) => senderOnce().run(rec) });
const jwks = kernelJwks();

const bearer = (req: IncomingMessage, token: string) => {
  const a = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const b = Buffer.from(token);
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};
const json = (res: ServerResponse, status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new AuthInputError("request too large");
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

/** The board's sign-in routes (bearer whatsapp_auth_token): status, check, the QR device flow, the phone code, disconnect. */
async function authRoute(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (!bearer(req, authToken)) return json(res, 401, { error: "unauthorized" });
  const route = `${req.method} ${path}`;
  try {
    switch (route) {
      case "GET /auth/status":
        return json(res, 200, auth.status());
      case "GET /auth/check": {
        const s = auth.status();
        return json(res, 200, s.state === "ok" ? { ok: true } : { ok: false, message: s.detail ?? "WhatsApp isn't linked.", fix: "Connect" });
      }
      case "POST /auth/device":
        return json(res, 200, await auth.deviceStart());
      case "GET /auth/device":
        return json(res, 200, auth.deviceState());
      case "POST /auth/device/cancel":
        auth.cancel();
        return json(res, 200, { ok: true });
      case "POST /auth/phone": {
        const b = await body(req);
        if (typeof b?.phone !== "string" || b.phone.length > 20) return json(res, 400, { error: "send { phone }" });
        return json(res, 200, await auth.phone(b.phone));
      }
      case "POST /auth/disconnect":
        await auth.disconnect();
        return json(res, 200, { ok: true });
      default:
        return json(res, 404, { error: "not found" });
    }
  } catch (err) {
    if (err instanceof AuthInputError) return json(res, 400, { error: err.message });
    log.error({ route, err: String((err as Error)?.message ?? err).slice(0, 200) }, "sign-in route failed");
    return json(res, 500, { error: "whatsapp-live couldn't do that; try again" });
  }
}

const http = createServer(async (req, res) => {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return void res.writeHead(400).end();
  }
  if (url.pathname === "/healthz") {
    const s = auth.status();
    // channels: what Settings reads (probe.channels, keyed by channel id): linked, and the Aiden chat bound.
    return json(res, 200, { ok: true, state: s.state, channels: { whatsapp: s.state === "ok" && !!store.getKv("aiden_chat") }, ...(s.state === "expired" && s.detail ? { detail: s.detail } : {}) });
  }
  if (url.pathname.startsWith("/auth/")) return authRoute(req, res, url.pathname);
  if (url.pathname === "/transport/send") {
    if (!bearer(req, moduleToken)) return void res.writeHead(401).end();
    if (req.method !== "POST") return void res.writeHead(405).end();
    try {
      const m = (await body(req)) as Message | undefined;
      if (typeof m?.text !== "string") return json(res, 400, { error: "send a message { kind, text }" });
      return json(res, 200, await channel.transport(m));
    } catch (err) {
      log.warn({ err: String((err as Error)?.message ?? err).slice(0, 200) }, "transport send failed");
      return json(res, 502, { sent: false });
    }
  }
  if (url.pathname.startsWith("/aidenhq/v1/executor/")) {
    try {
      if (await executorFor()(req, res)) return;
    } catch (err) {
      log.error({ err: String((err as Error)?.message ?? err).slice(0, 200) }, "executor failed");
      if (!res.headersSent) return json(res, 500, { error: "executor failed" });
      return;
    }
  }
  if (url.pathname.startsWith("/summon/")) {
    if (!bearer(req, serviceKey)) return void res.writeHead(401).end();
    if (req.method !== "POST") return void res.writeHead(405).end();
    try {
      const r = await summon.handle(url.pathname.slice("/summon/".length), await body(req));
      return json(res, r.status, r.body);
    } catch (err) {
      return json(res, err instanceof AuthInputError || err instanceof SyntaxError ? 400 : 500, { error: "bad request" });
    }
  }
  if (url.pathname !== "/mcp") return void res.writeHead(404).end();
  if (!bearer(req, serviceKey)) return void res.writeHead(401).end();
  if (req.method !== "POST") return void res.writeHead(405).end();
  try {
    const b = await body(req);
    // Every tools/call needs the kernel's assertion of who is calling; a refusal is a tool result the agent can read.
    const msgs = (Array.isArray(b) ? b : [b]) as { id?: unknown; method?: unknown }[];
    if (msgs.some((m) => m?.method === "tools/call")) {
      try {
        await verifyCaller(req, jwks, process.env.AIDENHQ_MODULE ?? "whatsapp");
      } catch (err) {
        const reason = (err as Error).message;
        log.warn({ reason }, "tool call refused");
        const refusal = (m: { id?: unknown }) => ({ jsonrpc: "2.0", id: m?.id ?? null, result: { isError: true, content: [{ type: "text", text: `Refused: ${reason}` }] } });
        return json(res, 200, Array.isArray(b) ? msgs.map(refusal) : refusal(msgs[0]!));
      }
    }
    const server = buildServer({ store, aliases: names, me: auth.me, connected: () => auth.status().state === "ok" });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, b);
  } catch (err) {
    log.error({ err: String((err as Error)?.message ?? err).slice(0, 200) }, "request failed");
    if (!res.headersSent) res.writeHead(500).end();
  }
});

http.listen(port, "0.0.0.0", () => log.info({ port }, "whatsapp-live listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    ingest.stop();
    http.close();
    // wa disconnects cleanly on SIGTERM: wait for it, but never past compose's stop timeout.
    void Promise.race([auth.close(), new Promise((r) => setTimeout(r, 8_000))]).finally(() => process.exit(0));
  });
