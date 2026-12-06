// The kernel's side of a foreign-runtime adapter ([R:core.adapter-signed-sends]): every write it sends carries an Ed25519
// `SendAuth` for exactly that write, signed with the vault's `send_auth_key`; adapters hold only the public key. Every
// call carries the adapter's own bearer (`adapter_<service>_key`). The client is an `Executor` for `transport.kind:
// "adapter"` connections: `execute` sends a recorded write once, and `status` asks the adapter's ledger.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ACCOUNT_TOOL, AccountAnswer, argsDigest, AUTH_META, canonicalJson, SEND_AUTH_TTL_MS, SendAnswer, signSendAuth, STATUS_TOOL, StatusAnswer } from "@aidenhq/core-sdk/adapter";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { agentSignature, SYSTEM_SIGNER, type Executor } from "../writes/index.ts";
import type { Vault } from "./moddb.ts";

/** Where a connection's adapter listens; the updater places adapters in phase 7, tests and the dev host pass their own. */
export type AdapterAt = { service: string; url: string };
/**
 * One MCP `tools/call` to an adapter. `sent: false` means the request provably never left (the session could not be
 * opened); any failure after that is `sent: true` with an `error`, because the adapter may have acted.
 */
export type AdapterCall = (c: { url: string; bearer: string; tool: string; args: unknown; meta?: Record<string, unknown>; timeoutMs: number }) => Promise<
  { sent: false; error: string } | { sent: true; error: string } | { sent: true; result: unknown }
>;
export type AdapterClientOpts = {
  store: Store;
  ws: WorkspaceId;
  vault: Vault;
  locate(connection: string): AdapterAt | undefined;
  // The signature template, per workspace (the live `agent_signature` setting).
  signature(ws: WorkspaceId): string;
  call?: AdapterCall;
  timeoutMs?: number;
  now?: () => number;
};
export type AdapterClient = Executor & {
  /** The account the adapter is signed in as now, or undefined when it is signed out or cannot be reached. */
  account(connection: string): Promise<string | undefined>;
  status: NonNullable<Executor["status"]>;
  /** One read tool of an adapter connection, over MCP with the adapter's own bearer; an adapter that cannot be reached is a failure, never a retry. */
  read(connection: string, tool: string, args: unknown, timeoutMs?: number): Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;
  /** The files an adapter for `service` is given (phase 7 mounts them read-only); created at first use. */
  keys(service: string): { publicKey: string; bearer: string };
};

const SEND_AUTH_KEY = "send_auth_key";
const SEND_AUTH_PUB = "send_auth_key.pub";
const SERVICE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// Longer than an adapter's own vendor wait (Telegram's send waits up to 60 s for its confirmation).
const CALL_MS = 120_000;
const READ_MS = 30_000;
const SETTLE_POLL_MS = 1_000;

const WriteRow = z.object({
  connection: z.string(),
  tool: z.string(),
  account: z.string().nullable(),
  args: z.unknown(),
  rendered: z.unknown(),
  digest: z.string(),
  effect_key: z.string(),
  state: z.string(),
  origin: z.object({ kind: z.string(), module: z.string().optional() }).nullable(),
  agent: z.string().nullable(),
});

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The MCP client call: a fresh stateless session per call, so a failed session is never re-used and nothing is replayed. */
export const mcpCall: AdapterCall = async (c) => {
  const args = z.record(z.string(), z.unknown()).safeParse(c.args);
  if (!args.success) return { sent: false, error: "a tool call's arguments must be an object" };
  const client = new Client({ name: "aidenhq-kernel", version: "1" });
  // Opening the session is bounded by the same deadline; it sends no tool call, so a failure here sent nothing.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out opening the session")), c.timeoutMs)));
    await Promise.race([client.connect(new StreamableHTTPClientTransport(new URL(c.url), { requestInit: { headers: { authorization: `Bearer ${c.bearer}` } } })), expired]);
  } catch (err) {
    await client.close().catch(() => undefined);
    return { sent: false, error: `the adapter could not be reached: ${errText(err)}` };
  } finally {
    clearTimeout(timer);
  }
  try {
    return { sent: true, result: await client.callTool({ name: c.tool, arguments: args.data, ...(c.meta ? { _meta: c.meta } : {}) }, undefined, { timeout: c.timeoutMs }) };
  } catch (err) {
    return { sent: true, error: errText(err) };
  } finally {
    await client.close().catch(() => undefined);
  }
};

// The adapter's answer is JSON in the tool result's first text block.
function answerText(result: unknown): unknown {
  const r = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) }).safeParse(result);
  const t = r.success ? r.data.content.find((c) => c.type === "text")?.text : undefined;
  if (t === undefined) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** The kernel's send key and each adapter's bearer in the vault, generated at first use and read on every use, never cached, so every
 * kernel process signs with the key the vault holds now; the public half is re-derived each time, so it always matches. The updater
 * runs `keys` (through `aidenhq provision`) before it mounts these files into an adapter's container. */
export function adapterKeys(vault: Vault) {
  function privateKey(): KeyObject {
    if (vault.get(SEND_AUTH_KEY) === undefined) {
      const { privateKey: k } = generateKeyPairSync("ed25519");
      vault.put(SEND_AUTH_KEY, k.export({ type: "pkcs8", format: "pem" }).toString());
    }
    const k = createPrivateKey(z.string().parse(vault.get(SEND_AUTH_KEY)));
    if (k.asymmetricKeyType !== "ed25519") throw new Error(`${SEND_AUTH_KEY} is not an Ed25519 private key: delete it and restart to generate one`);
    const pub = createPublicKey(k).export({ type: "spki", format: "pem" }).toString();
    if (vault.get(SEND_AUTH_PUB) !== pub.trim()) vault.put(SEND_AUTH_PUB, pub);
    return k;
  }
  function bearer(service: string): string {
    if (!SERVICE.test(service)) throw new Error(`bad adapter service name ${service}`);
    const name = `adapter_${service}_key`;
    if (vault.get(name) === undefined) vault.put(name, randomBytes(32).toString("base64url"));
    return z.string().min(32).parse(vault.get(name));
  }
  const keys = (service: string) => {
    privateKey();
    return { publicKey: z.string().parse(vault.get(SEND_AUTH_PUB)), bearer: bearer(service) };
  };
  return { privateKey, bearer, keys };
}

export function adapterClient(o: AdapterClientOpts): AdapterClient {
  const call = o.call ?? mcpCall;
  const now = o.now ?? Date.now;
  const timeoutMs = o.timeoutMs ?? CALL_MS;
  const { privateKey, bearer, keys } = adapterKeys(o.vault);

  // Everything before the call: any failure here sent nothing, so it is `failed`, never `unknown`.
  async function prepare(w: Parameters<Executor["execute"]>[0]): Promise<{ at: AdapterAt; row: z.infer<typeof WriteRow>; token: string; bearer: string } | { error: string }> {
    const at = o.locate(w.connection);
    if (!at) return { error: `no adapter serves ${w.connection}: it is not placed on this install` };
    // The row is the authority: the request sent is the one recorded, unchanged since its digest was taken.
    const row = await loadWrite(w.writeId);
    if (!row || row.state !== "sending" || row.connection !== w.connection || row.tool !== w.tool || row.effect_key !== w.effectKey) {
      return { error: "the write is not the one being sent: nothing was sent" };
    }
    // The adapter runs the logical args itself; a write approved as a rendered request would run something else.
    if (row.rendered !== null) return { error: `${w.connection} sends the signed args, not a rendered request: nothing was sent` };
    const digest = createHash("sha256")
      .update(canonicalJson({ connection: row.connection, tool: row.tool, account: row.account ?? undefined, args: row.args, rendered: undefined }))
      .digest("hex");
    if (digest !== row.digest) return { error: "the write changed after it was recorded: nothing was sent" };
    // The signer the write was signed as (writes' `request`), so the adapter checks the signed field independently; an
    // owner's own action carries the owner's words unsigned (writes' `unattended`), and its token says so.
    const owner = row.agent === null && row.origin?.kind === "owner";
    const name = row.agent ?? (row.origin?.kind === "module" && row.origin.module ? row.origin.module : SYSTEM_SIGNER);
    const token = signSendAuth(privateKey(), {
      workspace: o.ws,
      writeId: w.writeId,
      effectKey: row.effect_key,
      connection: row.connection,
      tool: row.tool,
      digest: argsDigest(row.args),
      exp: now() + SEND_AUTH_TTL_MS,
      // The account the write was approved for (fixed at intent): the adapter refuses it once it is signed in as another.
      ...(row.account !== null ? { account: row.account } : {}),
      signature: agentSignature(o.signature(o.ws), name),
      ...(owner ? { owner: true } : {}),
    });
    return { at, row, token, bearer: bearer(at.service) };
  }

  async function status(w: { connection: string; effectKey: string }, budgetMs = timeoutMs): Promise<{ state: "delivered" | "failed" | "unknown" | "in_flight"; result?: unknown }> {
    const at = o.locate(w.connection);
    if (!at) throw new Error(`no adapter serves ${w.connection}`);
    const r = await call({ url: at.url, bearer: bearer(at.service), tool: STATUS_TOOL, args: { workspace: o.ws, effectKey: w.effectKey }, timeoutMs: budgetMs });
    if ("error" in r) throw new Error(`${w.connection}: status unavailable: ${r.error}`);
    const s = StatusAnswer.safeParse(answerText(r.result));
    if (!s.success) throw new Error(`${w.connection}: the adapter's status answer could not be read`);
    return { state: s.data.state, ...(s.data.result !== undefined ? { result: s.data.result } : {}) };
  }

  // The answer was lost, or the adapter is still sending: its ledger settles the outcome. Asking never resends; it asks
  // again only while the ledger says the send is in flight, until the call's deadline. Anything else unproved is `unknown`.
  async function settle(w: { connection: string; effectKey: string }, why: string): Promise<Awaited<ReturnType<Executor["execute"]>>> {
    const until = now() + timeoutMs;
    for (let left = timeoutMs; left > 0; left = until - now()) {
      const s = await status(w, left).catch(() => undefined);
      if (s?.state === "delivered") return { outcome: "delivered", result: s.result ?? null };
      if (s?.state === "failed") return { outcome: "failed", error: `${why}; the adapter's ledger records a failure` };
      if (s?.state !== "in_flight") break;
      await Bun.sleep(Math.min(SETTLE_POLL_MS, Math.max(0, until - now())));
    }
    return { outcome: "unknown", why };
  }

  async function loadWrite(writeId: string) {
    const { rows } = await o.store.pool.query(
      `select w.connection, w.tool, w.account, w.args, w.rendered, w.digest, w.effect_key, w.state, w.origin, g.name as agent
       from core.writes w left join core.agents g on g.workspace_id = w.workspace_id and g.id = w.agent_id
       where w.workspace_id = $1 and w.id = $2`,
      [o.ws, writeId],
    );
    return rows[0] === undefined ? undefined : WriteRow.parse(rows[0]);
  }

  return {
    async account(connection) {
      const at = o.locate(connection);
      if (!at) return undefined;
      const r = await call({ url: at.url, bearer: bearer(at.service), tool: ACCOUNT_TOOL, args: {}, timeoutMs: 10_000 });
      if (!("result" in r)) return undefined;
      const a = AccountAnswer.safeParse(answerText(r.result));
      return a.success ? (a.data.account ?? undefined) : undefined;
    },
    keys,

    async read(connection, tool, args, timeout) {
      const at = o.locate(connection);
      if (!at) return { ok: false, error: `no adapter serves ${connection}: it is not placed on this install` };
      const r = await call({ url: at.url, bearer: bearer(at.service), tool, args, timeoutMs: timeout ?? READ_MS });
      return "result" in r ? { ok: true, result: r.result } : { ok: false, error: r.error };
    },

    async execute(w) {
      const p = await prepare(w).catch((err: unknown) => ({ error: `the send could not be prepared: ${errText(err)}` }));
      if ("error" in p) return { outcome: "failed", error: p.error };
      const r = await call({ url: p.at.url, bearer: p.bearer, tool: p.row.tool, args: p.row.args, meta: { [AUTH_META]: p.token }, timeoutMs });
      if (!r.sent) return { outcome: "failed", error: r.error };
      if ("error" in r) return settle(w, `the adapter's answer was lost: ${r.error}`);
      const a = SendAnswer.safeParse(answerText(r.result));
      // An answer that isn't one (an error result for args the schema rejected before the handler ran): the ledger settles it.
      if (!a.success) return settle(w, "the adapter's answer could not be read");
      switch (a.data.outcome) {
        case "delivered":
          return { outcome: "delivered", result: a.data.result };
        case "failed":
          return { outcome: "failed", error: a.data.error };
        case "refused":
          return { outcome: "failed", error: `the adapter refused the send (${a.data.why})${a.data.reason ? `: ${a.data.reason}` : ""}` };
        case "unknown":
          return { outcome: "unknown", why: a.data.why };
        case "in_flight":
          return settle(w, "the adapter is still sending this write");
        default: {
          const never: never = a.data;
          return never;
        }
      }
    },

    // Throws when the adapter can't answer or is still sending, so the caller asks again later instead of recording a
    // delivered write as unknown.
    status: async (w) => {
      const s = await status(w);
      if (s.state === "in_flight") throw new Error(`${w.connection}: the adapter is still sending ${w.effectKey}`);
      return s.state === "delivered" ? { state: "delivered", result: s.result ?? null } : s.state;
    },
  };
}
