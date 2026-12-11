import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  ACCOUNT_TOOL, adapterGuard, bearerOk, effectLedger, PAIR_CANCEL_TOOL, PAIR_START_TOOL, PAIR_STATUS_TOOL, PAIR_SUBMIT_TOOL, PairStartArgs, PairSubmitArgs, STATUS_TOOL, StatusArgs, toolResult, UNPAIR_TOOL,
  type Outcome, type SendDecl,
} from "./adapter.ts";

// What every chat adapter's `main.ts` and MCP server owe the kernel alike: the process plumbing (logs, secrets, the bearer, the HTTP
// server, shutdown), the reserved tools (account, status, the feed's `_updates` and `_wait`, `_history`, `_notices`, pairing) and the
// write loop through `adapterGuard`. An adapter keeps its sign-in state machine, client, ingest, filter and send.

export type Log = { info(f: object, msg?: string): void; warn(f: object, msg?: string): void; error(f: object, msg?: string): void };
const line = (level: string) => (f: object, msg?: string) => process.stdout.write(`${JSON.stringify({ level, time: new Date().toISOString(), ...f, msg })}\n`);
export const adapterLog: Log = { info: line("info"), warn: line("warn"), error: line("error") };

export const must = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
export const dataDir = (): string => process.env.DATA_DIR ?? "/data";
const secretsDir = (): string => process.env.SECRETS_DIR ?? "/run/secrets";
/** A secret file under SECRETS_DIR (read-only mounts), trimmed; empty when absent. Read on each call: an owner pastes one while the service runs. */
export const secret = (name: string): string => {
  try {
    return readFileSync(join(secretsDir(), name), "utf8").trim();
  } catch {
    return "";
  }
};

export const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
export const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

/**
 * The adapter's guard, from the environment: the workspace, the connection the kernel signs for and its public key, and the effect
 * ledger beside the data. `account` is the account the adapter is signed in as now (undefined when it is not), which a write approved
 * for another account is refused against.
 */
export function guardFor(connection: string, account: () => string | undefined) {
  return adapterGuard({ workspace: must("WORKSPACE"), connection: process.env.CONNECTION ?? connection, publicKey: secret("send_auth_key.pub"), ledger: effectLedger(join(dataDir(), "effects.sqlite")), account });
}

/** The kernel's bearer for this adapter: the vault's `adapter_<service>_key`, the service the manifest's `transport` names. Read first, so a missing mount stops the adapter before it opens a vendor session. */
export function adapterBearer(service: string): string {
  const file = `adapter_${process.env.SERVICE ?? service}_key`;
  const bearer = secret(file);
  if (!bearer) throw new Error(`${join(secretsDir(), file)} is missing: the kernel's bearer for this adapter`);
  return bearer;
}

/** What a closing adapter gets to flush its vendor session (TDLib's database) after SIGTERM, inside compose's 10 s stop timeout. It exits the moment `close()` ends. */
export const SHUTDOWN_MS = 8_000;

/**
 * Serves `build()`'s MCP server on `/mcp` behind the kernel's `bearer`, with `/healthz`
 * for liveness only. One server and transport per request. On SIGTERM/SIGINT it stops listening
 * and waits for `close()`, but never past `SHUTDOWN_MS`; a close slower than 1 s is logged.
 */
export function serveAdapter(o: { name: string; bearer: string; build: () => McpServer; close: () => Promise<unknown>; port?: number }): Server {
  const bearer = o.bearer;
  const http = createServer(async (req, res) => {
    // Liveness only: pairing state is behind the bearer (`<service>_owner`).
    if (req.url === "/healthz") return void res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    if (!bearerOk(req.headers.authorization, bearer)) return void res.writeHead(401).end();
    if (req.url !== "/mcp") return void res.writeHead(404).end();
    const server = o.build();
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      adapterLog.error({ err: (err instanceof Error ? err.message : String(err)).slice(0, 200) }, "request failed");
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  http.listen(o.port ?? Number(process.env.PORT ?? 8090), "0.0.0.0", () => adapterLog.info({}, `${o.name} listening`));
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.on(sig, () => {
      http.close();
      const at = Date.now();
      void Promise.race([o.close(), new Promise((r) => setTimeout(r, SHUTDOWN_MS))]).finally(() => {
        if (Date.now() - at > 1_000) adapterLog.warn({ ms: Date.now() - at }, `${o.name} close was slow`);
        process.exit(0);
      });
    });
  return http;
}

type Step<A = unknown> = [description: string, run: (a: A) => Promise<unknown> | unknown];
const NONE = z.strictObject({});

/**
 * The reserved `aidenhq_pair_*` tools (the kernel's `signins` relays them). Each step answers what the tool should; a thrown error
 * reaches the caller only when `safe` says its words are made for the owner, never the request, which may hold a password.
 */
export function pairing(server: McpServer, o: { safe: (e: unknown) => boolean; start: Step<z.infer<typeof PairStartArgs>>; status: Step; submit: Step<z.infer<typeof PairSubmitArgs>>; cancel: Step; unpair: Step }): void {
  const run = <S extends z.ZodObject>(name: string, input: S, [description, fn]: Step<z.infer<S>>) =>
    server.registerTool(name, { description, inputSchema: input as z.ZodObject, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }, async (a) => { // as: S is a ZodObject; the SDK types args from the schema it is given
      try {
        return json(await fn(a as z.infer<S>)); // as: the SDK parsed args with this very schema
      } catch (e) {
        return fail(o.safe(e) ? (e as Error).message /* as: `safe` vouches that it is an Error made for the owner */ : "the adapter couldn't do that; try again");
      }
    });
  run(PAIR_START_TOOL, PairStartArgs, o.start);
  run(PAIR_STATUS_TOOL, NONE, o.status);
  run(PAIR_SUBMIT_TOOL, PairSubmitArgs, o.submit);
  run(PAIR_CANCEL_TOOL, NONE, o.cancel);
  run(UNPAIR_TOOL, NONE, o.unpair);
}

const Cursor = z.string().regex(/^[0-9]{1,15}$/);
type Feed = { page(after: number, limit: number): unknown; wait(after: number | undefined, ms: number, signal?: AbortSignal): Promise<number> };

/**
 * The tools every adapter registers after its reads and pairing: the `<service>_notices` the module's worker hands to the host, the
 * source's feed (`_updates`, `_wait`), its history read (answers `notConnected` unless `connected()`), the account and status tools,
 * and one tool per write, each through the guard. `dispatch` makes the vendor call for a verified write; `settled` hears a verdict
 * the kernel reached (delivered or failed) for an effect key.
 */
export function registerAdapterTools<W extends { description: string; input: z.ZodObject; decl: SendDecl; destructive: boolean }>(
  server: McpServer,
  d: {
    service: string;
    guard: ReturnType<typeof adapterGuard>;
    notices: () => unknown[];
    feed?: Feed;
    history?: { description: string; input: z.ZodObject; connected: () => boolean; notConnected: string; read: (args: never) => Promise<unknown> | unknown };
    writes: Record<string, W>;
    dispatch: (tool: string, w: W, args: unknown, effectKey: string) => Promise<Outcome>;
    settled?: (effectKey: string) => void;
  },
): void {
  const reading = { readOnlyHint: true };
  // Read by the module's worker, which hands each notice to the host's `notify(text, { key, kind })`; answers even while signed out.
  server.registerTool(`${d.service}_notices`, { description: "What the owner is to be told about the account's session: a sign-out or halt the vendor caused, under a stable key.", inputSchema: NONE, annotations: reading }, async () => json({ notices: d.notices() }));
  // The module's source reads these, and a manifest `named` tool reaches no agent by a plain `read` grant: the queue's text is unfenced and a read trims it.
  // Outside `read()`: the queue answers while signed out, so a revoked session's last updates still reach the source.
  const feed = d.feed;
  if (feed) {
    server.registerTool(`${d.service}_updates`, { description: "The source's feed: updates after the cursor `after` (what the last page ended at, which also acknowledges everything up to it), in order, with the cursor to pass next.", inputSchema: z.strictObject({ after: Cursor, limit: z.number().int().min(1).max(200).optional() }), annotations: reading }, async (a) => json(feed.page(Number(a.after), a.limit ?? 100)));
    server.registerTool(`${d.service}_wait`, { description: "The source's doorbell: the feed's head (its newest seq) as soon as it differs from `after`, else after `wait_ms`. Reads and acknowledges nothing.", inputSchema: z.strictObject({ after: Cursor.optional(), wait_ms: z.number().int().min(0).max(25_000).optional() }), annotations: reading }, async (a, extra) => json({ head: String(await feed.wait(a.after === undefined ? undefined : Number(a.after), a.wait_ms ?? 0, extra.signal)) }));
  }
  const history = d.history;
  if (history)
    server.registerTool(`${d.service}_history`, { description: history.description, inputSchema: history.input, annotations: reading }, async (a) => {
      if (!history.connected()) return fail(history.notConnected);
      try {
        return json(await history.read(a as never)); // as: the tool's own input schema parsed `a`
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    });
  server.registerTool(ACCOUNT_TOOL, { description: "The account this adapter is signed in as now, which the kernel ties a write to at intent.", inputSchema: NONE, annotations: reading }, async () => json({ account: d.guard.account() ?? null }));
  server.registerTool(STATUS_TOOL, { description: "The state of a write by its effect key.", inputSchema: StatusArgs, annotations: reading }, async (args) => {
    const r = d.guard.status(args);
    // Only a verdict settles: `unknown` is neither delivery nor refusal, and the message may still arrive.
    if (r.state === "delivered" || r.state === "failed") d.settled?.(StatusArgs.parse(args).effectKey);
    return toolResult(r);
  });
  for (const [name, w] of Object.entries(d.writes))
    server.registerTool(
      name,
      { description: w.description, inputSchema: w.input, annotations: { readOnlyHint: false, destructiveHint: w.destructive, openWorldHint: true } },
      async (args, extra) => toolResult(await d.guard.send(name, w.decl, { args, meta: extra._meta }, (v) => d.dispatch(name, w, args, v.effectKey))),
    );
}
