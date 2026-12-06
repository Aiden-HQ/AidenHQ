// The kernel's side of a foreign-runtime adapter ([R:core.adapter-signed-sends]): every write it sends carries an Ed25519
// `SendAuth` for exactly that write, signed with the vault's `send_auth_key`; adapters hold only the public key. Every
// call carries the adapter's own bearer (`adapter_<service>_key`). The client is an `Executor` for `transport.kind:
// "adapter"` connections: `execute` sends a recorded write once, and `status` asks the adapter's ledger.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { argsDigest, AUTH_META, SEND_AUTH_TTL_MS, SendAnswer, signSendAuth, STATUS_TOOL, StatusAnswer } from "@aidenhq/core-sdk/adapter";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import { agentSignature, canonical, SYSTEM_SIGNER, type Executor } from "../writes/index.ts";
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
  status: NonNullable<Executor["status"]>;
  /** The files an adapter for `service` is given (phase 7 mounts them read-only); created at first use. */
  keys(service: string): { publicKey: string; bearer: string };
};

const SEND_AUTH_KEY = "send_auth_key";
const SEND_AUTH_PUB = "send_auth_key.pub";
const SERVICE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// Longer than an adapter's own vendor wait (Telegram's send waits up to 60 s for its confirmation).
const CALL_MS = 120_000;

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
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(c.url), { requestInit: { headers: { authorization: `Bearer ${c.bearer}` } } }));
  } catch (err) {
    await client.close().catch(() => undefined);
    return { sent: false, error: `the adapter could not be reached: ${errText(err)}` };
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

export function adapterClient(o: AdapterClientOpts): AdapterClient {
  const call = o.call ?? mcpCall;
  const now = o.now ?? Date.now;
  const timeoutMs = o.timeoutMs ?? CALL_MS;
  let signer: KeyObject | undefined;

  // Generated at first use and kept in the vault; the public half is re-derived each time, so it always matches.
  function privateKey(): KeyObject {
    if (signer) return signer;
    if (o.vault.get(SEND_AUTH_KEY) === undefined) {
      const { privateKey: k } = generateKeyPairSync("ed25519");
      o.vault.put(SEND_AUTH_KEY, k.export({ type: "pkcs8", format: "pem" }).toString());
    }
    const k = createPrivateKey(z.string().parse(o.vault.get(SEND_AUTH_KEY)));
    if (k.asymmetricKeyType !== "ed25519") throw new Error(`${SEND_AUTH_KEY} is not an Ed25519 private key: delete it and restart to generate one`);
    const pub = createPublicKey(k).export({ type: "spki", format: "pem" }).toString();
    if (o.vault.get(SEND_AUTH_PUB) !== pub.trim()) o.vault.put(SEND_AUTH_PUB, pub);
    signer = k;
    return k;
  }
  function bearer(service: string): string {
    if (!SERVICE.test(service)) throw new Error(`bad adapter service name ${service}`);
    const name = `adapter_${service}_key`;
    if (o.vault.get(name) === undefined) o.vault.put(name, randomBytes(32).toString("base64url"));
    return z.string().min(32).parse(o.vault.get(name));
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
    keys: (service) => {
      privateKey();
      return { publicKey: z.string().parse(o.vault.get(SEND_AUTH_PUB)), bearer: bearer(service) };
    },

    async execute(w) {
      const at = o.locate(w.connection);
      if (!at) return { outcome: "failed", error: `no adapter serves ${w.connection}: it is not placed on this install` };
      // The row is the authority: the request sent is the one recorded, unchanged since its digest was taken.
      const row = await loadWrite(w.writeId);
      if (!row || row.state !== "sending" || row.connection !== w.connection || row.tool !== w.tool || row.effect_key !== w.effectKey) {
        return { outcome: "failed", error: "the write is not the one being sent: nothing was sent" };
      }
      const digest = createHash("sha256")
        .update(canonical({ connection: row.connection, tool: row.tool, account: row.account ?? undefined, args: row.args, rendered: row.rendered ?? undefined }))
        .digest("hex");
      if (digest !== row.digest) return { outcome: "failed", error: "the write changed after it was recorded: nothing was sent" };
      // The signer the write was signed as (writes' `request`), so the adapter checks the signed field independently.
      const name = row.agent ?? (row.origin?.kind === "module" && row.origin.module ? row.origin.module : SYSTEM_SIGNER);
      const token = signSendAuth(privateKey(), {
        writeId: w.writeId,
        effectKey: row.effect_key,
        connection: row.connection,
        tool: row.tool,
        digest: argsDigest(row.args),
        exp: now() + SEND_AUTH_TTL_MS,
        signature: agentSignature(o.signature(o.ws), name),
      });
      const r = await call({ url: at.url, bearer: bearer(at.service), tool: row.tool, args: row.args, meta: { [AUTH_META]: token }, timeoutMs });
      if (!r.sent) return { outcome: "failed", error: r.error };
      if ("error" in r) return { outcome: "unknown", why: `the adapter's answer was lost: ${r.error}` };
      const a = SendAnswer.safeParse(answerText(r.result));
      if (!a.success) return { outcome: "unknown", why: "the adapter's answer could not be read" };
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
          return { outcome: "unknown", why: "the adapter is already sending this write" };
        default: {
          const never: never = a.data;
          return never;
        }
      }
    },

    // Throws when the adapter can't answer or is still sending, so the caller asks again later instead of recording a
    // delivered write as unknown.
    async status(w) {
      const at = o.locate(w.connection);
      if (!at) throw new Error(`no adapter serves ${w.connection}`);
      const r = await call({ url: at.url, bearer: bearer(at.service), tool: STATUS_TOOL, args: { effectKey: w.effectKey }, timeoutMs });
      if ("error" in r) throw new Error(`${w.connection}: status unavailable: ${r.error}`);
      const s = StatusAnswer.safeParse(answerText(r.result));
      if (!s.success) throw new Error(`${w.connection}: the adapter's status answer could not be read`);
      if (s.data.state === "in_flight") throw new Error(`${w.connection}: the adapter is still sending ${w.effectKey}`);
      return s.data.state;
    },
  };
}
