// microsoft-365-mcp: Outlook mail and calendar and OneDrive as the owner, on Microsoft Graph (docs/design/microsoft-365.md).
// One service holds the token: the board's sign-in (/auth/*, through the kernel with the module's auth token), the tools (/mcp,
// with the connection's key and the kernel's caller assertion), and the mail and drive feeds into the kernel's event log.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { kernelJwks } from "@aidenhq/sdk/caller";
import { drainLoop, fileStore, flushEvents, kernelEvents } from "@aidenhq/sdk/event-send";
import { serveModuleMcp } from "@aidenhq/sdk/module-mcp";
import { bearer, env, json, readJson, serviceLog } from "@aidenhq/sdk/service-kit";
import { SignInError } from "@aidenhq/sdk/vendor/oauth";
import { Feeds, type FeedEvent } from "./feed.js";
import { graph, microsoftAuth, NO_CLIENT } from "./graph.js";
import { State } from "./state.js";
import { tools } from "./tools.js";

const log = serviceLog("microsoft-365-mcp", ["token", "code", "refresh_token"]);
const stateDir = process.env.MICROSOFT_STATE_DIR ?? "/state";
// The owner's own Entra app's client ID (pasted in the setup steps), read at each sign-in.
const clientId = () => env("MICROSOFT_CLIENT_ID") || undefined;
const auth = microsoftAuth({ stateDir, clientId });
const call = graph(auth);
const state = new State(stateDir);

const mcp = serveModuleMcp({ name: process.env.AIDENHQ_MODULE ?? "microsoft", tools: tools({ call, auth, state }), key: () => env("MCP_TOKEN"), jwks: kernelJwks() });

// The kernel's event log with this module's own token (role kernel.events): events wait in a durable outbox file until the kernel answered for each.
if (env("MODULE_TOKEN")) {
  const kernel = kernelEvents(process.env.AIDENHQ_KERNEL_URL ?? "http://10.231.0.1:3130", env("MODULE_TOKEN"), "microsoft_365");
  const outbox = fileStore<FeedEvent>(join(stateDir, "event-outbox.json"));
  const drain = drainLoop(() => flushEvents(outbox, kernel.post, (r) => log.warn({ id: r.id, why: r.why.slice(0, 200) }, "the kernel's log refused an event; dropped")), { log: (m, f) => log.warn(f ?? {}, m) });
  const post = async (events: FeedEvent[]) => {
    const held = outbox.load(), ids = new Set(held.map((e) => e.id));
    outbox.save([...held, ...events.filter((e) => !ids.has(e.id))]);
    drain.kick();
  };
  const gap = async (scope: string, why: string) => log.warn({ scope, gap: true }, why);
  new Feeds({ call, auth, state, post, scope: (r) => kernel.scope(r), gap, log }).start();
} else log.warn("no module token; the mail and drive feeds are off");

async function check(): Promise<{ ok: true } | { ok: false; message: string; fix?: string }> {
  if (!auth.signedIn()) return { ok: false, message: clientId() ? "Microsoft 365 isn't connected." : NO_CLIENT, fix: "Connect" };
  try {
    await call("/me?$select=id");
    return { ok: true };
  } catch (err) {
    return auth.status().state === "expired" ? { ok: false, message: "Microsoft no longer accepts the sign-in.", fix: "Reconnect" } : { ok: false, message: `Microsoft Graph didn't answer: ${String((err as Error).message).slice(0, 200)}` };
  }
}

/** The board's sign-in, the SDK proxy's /auth/* contract: status, check, scopes, start, finish. */
async function handleAuth(req: IncomingMessage, res: ServerResponse, path: string) {
  if (!bearer(req, env("MICROSOFT_AUTH_TOKEN"))) return json(res, 401, { error: "unauthorized" });
  if (path === "/auth/status" && req.method === "GET") {
    // ignore: a failed live check leaves the stored state, which status still reports
    await auth.check?.().catch(() => undefined);
    const s = auth.status();
    // `client_id`: the board keeps the redirect a client last landed with per client, so a replaced Entra app starts from the https callback.
    return json(res, 200, { configured: true, ...s, ...(clientId() ? { client_id: clientId() } : {}), ...(s.state === "missing" && !clientId() ? { detail: NO_CLIENT } : {}) });
  }
  if (path === "/auth/check" && req.method === "GET") return json(res, 200, await check());
  try {
    if (path === "/auth/scopes" && req.method === "GET") return json(res, 200, await auth.signIn!.scopes());
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    const body = (await readJson(req, 64_000)) ?? {};
    if (path === "/auth/start") {
      if (typeof body.redirect_uri !== "string" || (body.scopes !== undefined && (!Array.isArray(body.scopes) || body.scopes.some((s: unknown) => typeof s !== "string")))) return json(res, 400, { error: "bad request" });
      return json(res, 200, await auth.signIn!.start(body.redirect_uri, body.scopes));
    }
    if (path === "/auth/finish") {
      if (typeof body.state !== "string" || typeof body.code !== "string" || body.code.length > 4096) return json(res, 400, { error: "bad request" });
      await auth.signIn!.finish(body.state, body.code);
      log.info({ scope: auth.status().scope }, "signed in to Microsoft 365");
      return json(res, 200, { ok: true });
    }
  } catch (err) {
    if (err instanceof SignInError || err instanceof SyntaxError) return json(res, 400, { error: err instanceof SignInError ? err.message : "bad request" });
    throw err;
  }
  return json(res, 404, { error: "not found" });
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  try {
    if (path === "/healthz") {
      const s = auth.status();
      const why = s.state === "missing" ? "Microsoft 365 not connected (Connect on the board)" : s.state === "expired" ? `Microsoft 365 sign-in expired: ${s.detail ?? ""} (Reconnect on the board)` : undefined;
      return json(res, why ? 503 : 200, { ok: !why, state: s.state, ...(why ? { detail: why } : {}) });
    }
    if (path.startsWith("/auth/")) return await handleAuth(req, res, path);
    if (await mcp(req, res)) return;
    res.writeHead(404).end();
  } catch (err) {
    log.error({ err: String((err as Error).message).slice(0, 300), path }, "request failed");
    if (!res.headersSent) res.writeHead(500).end();
  }
});
server.listen(Number(process.env.PORT ?? 8093), "0.0.0.0", () => log.info({ client: Boolean(clientId()) }, "microsoft-365-mcp listening"));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => server.close(() => process.exit(0)));
