// The adapter's side of a signed send [R:core.adapter-signed-sends]: `verifySend` checks the kernel's authorization,
// `effectLedger` remembers each effect key, and `adapterGuard` wraps every write handler with both. Transport-agnostic
// (any MCP server library) and Node built-ins only, so an adapter under any licence, on Node or Bun, can use it.
import { createHash, createPublicKey, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { endsSigned } from "./signature.ts";

/** The MCP `params._meta` key the kernel's authorization travels in. */
export const AUTH_META = "aidenhq/auth";
/** The reserved read tool every adapter answers from its ledger. */
export const STATUS_TOOL = "aidenhq_status";
/** How long an authorization stays valid, in milliseconds. */
export const SEND_AUTH_TTL_MS = 300_000;
// Room for every field at its limit, the signature in 4-byte characters, after base64url.
const MAX_TOKEN = 16_384;

const text = z.string().min(1).max(512);
/**
 * What the kernel authorizes. `exp` is epoch milliseconds. `signature` is the exact text the tool's signed field must
 * end with (the template rendered for the write's signer): the template is a live setting the adapter cannot know.
 * `owner` marks the owner's own action (a setup button), whose signed field carries the owner's words unsigned.
 */
export const SendAuth = z.strictObject({
  workspace: text,
  writeId: text,
  effectKey: text,
  connection: text,
  tool: text,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  exp: z.number().int().positive(),
  signature: z.string().max(1_024),
  owner: z.literal(true).optional(),
});
export type SendAuth = z.infer<typeof SendAuth>;

/** JSON with sorted keys and undefined dropped: the arguments' form both sides hash. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
export const argsDigest = (args: unknown) => createHash("sha256").update(canonical(args)).digest("hex");

/** The kernel's side: `<payload>.<signature>`, both base64url, signed over the payload's exact bytes. */
export function signSendAuth(privateKey: KeyObject | string, auth: SendAuth): string {
  const payload = Buffer.from(JSON.stringify(SendAuth.parse(auth)));
  return `${payload.toString("base64url")}.${sign(null, payload, privateKey).toString("base64url")}`;
}

/** The kernel's public key, refused unless it is Ed25519. */
export function sendAuthKey(pem: KeyObject | string): KeyObject {
  const key = typeof pem === "string" ? createPublicKey(pem) : pem;
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new Error("the send authorization key must be an Ed25519 public key");
  return key;
}

export type VerifyRefusal = "unsigned" | "bad_signature" | "altered" | "expired" | "no_agent_signature";
export type Verified = { ok: true; workspace: string; effectKey: string; writeId: string } | { ok: false; why: VerifyRefusal };

const tokenOf = (meta: unknown): unknown => (meta !== null && typeof meta === "object" ? Object.getOwnPropertyDescriptor(meta, AUTH_META)?.value : undefined);
function payloadOf(pub: KeyObject, token: string): unknown {
  const [body, sig, ...rest] = token.split(".");
  if (!body || !sig || rest.length) return undefined;
  const payload = Buffer.from(body, "base64url");
  try {
    if (!verify(null, payload, pub, Buffer.from(sig, "base64url"))) return undefined;
    return JSON.parse(payload.toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Whether the kernel authorized exactly this call. `workspace` and `connection` are the adapter's own (every adapter
 * trusts the same key, so a token for another workspace or connection is `altered`); `signs` is the tool's signed field, when it has one;
 * `now` is epoch milliseconds. The arguments are hashed as received: a write tool's schema must not add defaults or
 * transform values, or every send reads as `altered`.
 */
export function verifySend(pub: KeyObject, call: { tool: string; args: unknown; meta: unknown }, o: { workspace: string; connection: string; signs?: string; now: number }): Verified {
  const token = tokenOf(call.meta);
  if (typeof token !== "string" || !token) return { ok: false, why: "unsigned" };
  if (token.length > MAX_TOKEN) return { ok: false, why: "bad_signature" };
  const auth = SendAuth.safeParse(payloadOf(sendAuthKey(pub), token));
  if (!auth.success) return { ok: false, why: "bad_signature" };
  const a = auth.data;
  if (a.workspace !== o.workspace || a.connection !== o.connection || a.tool !== call.tool) return { ok: false, why: "altered" };
  if (o.now >= a.exp) return { ok: false, why: "expired" };
  if (argsDigest(call.args) !== a.digest) return { ok: false, why: "altered" };
  if (o.signs !== undefined && !a.owner) {
    const signed: unknown = call.args !== null && typeof call.args === "object" ? Object.getOwnPropertyDescriptor(call.args, o.signs)?.value : undefined;
    if (typeof signed !== "string" || !a.signature.trim() || !endsSigned(a.signature, signed)) return { ok: false, why: "no_agent_signature" };
  }
  return { ok: true, workspace: a.workspace, effectKey: a.effectKey, writeId: a.writeId };
}

/** A vendor call's outcome. `failed` only when the vendor provably did nothing; anything uncertain is `unknown`. */
export type Outcome = { outcome: "delivered"; result: unknown } | { outcome: "failed"; error: string } | { outcome: "unknown"; why: string };
export type Delivery = "delivered" | "failed" | "unknown";
/** A key's state for the status tool: `in_flight` while this process is still sending it, so the caller asks again later. */
export type EffectState = { state: Delivery | "in_flight"; result?: unknown };
const OutcomeRow = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("delivered"), result: z.unknown() }),
  z.object({ outcome: z.literal("failed"), error: z.string() }),
  z.object({ outcome: z.literal("unknown"), why: z.string() }),
]);
const CUT_OFF: Outcome = { outcome: "unknown", why: "the adapter stopped while sending: check the chat before asking again" };
const NEVER_RECEIVED: Outcome = { outcome: "failed", error: "the adapter never received this send; a status check closed it, so it can never run" };

export type Claim = { kind: "claimed" } | { kind: "recorded"; answer: Outcome } | { kind: "in_flight" };
export type EffectLedger = {
  /** Commits a `sending` row before the vendor call, or answers what the key already holds. Synchronous, so two concurrent requests never both claim. */
  begin(effectKey: string, info: { writeId: string; tool: string }): Claim;
  /** Records the vendor's answer for a key this process claimed. */
  finish(effectKey: string, out: Outcome): void;
  /** The key's state. A key never received is closed as `failed`, so a late request for it never runs. */
  status(effectKey: string): EffectState;
  close(): void;
};

/**
 * The adapter's record of `effectKey → state, result`, in a SQLite file under its data directory. One process owns the
 * file: on open, a `sending` row was left by a dead process and becomes `unknown`.
 */
export function effectLedger(path: string): EffectLedger {
  const db = new DatabaseSync(path);
  db.exec(`pragma journal_mode = wal; pragma synchronous = full;
    create table if not exists effects (effect_key text primary key, write_id text, tool text,
      state text not null check (state in ('sending', 'delivered', 'failed', 'unknown')), result text, at integer not null)`);
  const q = {
    claim: db.prepare("insert into effects (effect_key, write_id, tool, state, at) values (?, ?, ?, 'sending', ?) on conflict (effect_key) do nothing"),
    close: db.prepare("insert into effects (effect_key, state, result, at) values (?, 'failed', ?, ?) on conflict (effect_key) do nothing"),
    get: db.prepare("select state, result from effects where effect_key = ?"),
    finish: db.prepare("update effects set state = ?, result = ? where effect_key = ? and state = 'sending'"),
    cutOff: db.prepare("update effects set state = 'unknown', result = ? where effect_key = ? and state = 'sending'"),
  };
  db.prepare("update effects set state = 'unknown', result = ? where state = 'sending'").run(JSON.stringify(CUT_OFF));
  const inflight = new Set<string>();
  const row = (key: string) => z.object({ state: z.enum(["sending", "delivered", "failed", "unknown"]), result: z.string().nullable() }).optional().parse(q.get.get(key));
  const answerOf = (result: string | null): Outcome => OutcomeRow.catch(CUT_OFF).parse(result === null ? null : JSON.parse(result));
  return {
    begin(key, info) {
      if (q.claim.run(key, info.writeId, info.tool, Date.now()).changes === 1) {
        inflight.add(key);
        return { kind: "claimed" };
      }
      const r = row(key);
      if (r?.state === "sending" && inflight.has(key)) return { kind: "in_flight" };
      if (!r || r.state === "sending") {
        q.cutOff.run(JSON.stringify(CUT_OFF), key);
        return { kind: "recorded", answer: CUT_OFF };
      }
      return { kind: "recorded", answer: answerOf(r.result) };
    },
    finish(key, out) {
      inflight.delete(key);
      q.finish.run(out.outcome, JSON.stringify(out), key);
    },
    status(key) {
      q.close.run(key, JSON.stringify(NEVER_RECEIVED), Date.now());
      const r = row(key);
      if (r?.state === "sending" && inflight.has(key)) return { state: "in_flight" };
      if (!r || r.state === "sending") return { state: "unknown" };
      const a = answerOf(r.result);
      return a.outcome === "delivered" ? { state: "delivered", result: a.result } : { state: r.state };
    },
    close: () => db.close(),
  };
}

const ledgerKey = (workspace: string, effectKey: string) => `${workspace}:${effectKey}`;

/** A write tool's declaration, as its manifest's `sends` entry. */
export type SendDecl = { signs: string } | { none: string } | { refuse: string };
/** What an adapter answers for a write; the kernel parses it from the tool result's text. */
export const SendAnswer = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("delivered"), result: z.unknown() }),
  z.object({ outcome: z.literal("failed"), error: z.string() }),
  z.object({ outcome: z.literal("unknown"), why: z.string() }),
  z.object({ outcome: z.literal("in_flight") }),
  z.object({ outcome: z.literal("refused"), why: z.enum(["unsigned", "bad_signature", "altered", "expired", "no_agent_signature", "refused"]), reason: z.string().optional() }),
]);
export type SendAnswer = z.infer<typeof SendAnswer>;
export const StatusArgs = z.strictObject({ workspace: text, effectKey: text });
export const StatusAnswer = z.strictObject({ state: z.enum(["delivered", "failed", "unknown", "in_flight"]), result: z.unknown().optional() });

/** An MCP tool result carrying `answer` as JSON text; anything but a delivery is an error result. */
export const toolResult = (answer: SendAnswer | z.infer<typeof StatusAnswer>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(answer) }],
  ...("outcome" in answer && answer.outcome !== "delivered" ? { isError: true } : {}),
});

/**
 * The one wrapper around an adapter's write and destructive handlers: refuse, verify, claim, dispatch, record. `dispatch`
 * makes the vendor call and returns `failed` only for a documented no-effect rejection; a throw after it started is `unknown`.
 */
export function adapterGuard(o: { workspace: string; connection: string; publicKey: KeyObject | string; ledger: EffectLedger; now?: () => number }) {
  const pub = sendAuthKey(o.publicKey);
  const now = o.now ?? Date.now;
  return {
    async send(tool: string, decl: SendDecl, call: { args: unknown; meta: unknown }, dispatch: (v: { effectKey: string; writeId: string }) => Promise<Outcome>): Promise<SendAnswer> {
      if ("refuse" in decl) return { outcome: "refused", why: "refused", reason: decl.refuse };
      const v = verifySend(pub, { tool, args: call.args, meta: call.meta }, { workspace: o.workspace, connection: o.connection, ...("signs" in decl ? { signs: decl.signs } : {}), now: now() });
      if (!v.ok) return { outcome: "refused", why: v.why };
      // Effect keys are unique per workspace, so the ledger keys on both.
      const key = ledgerKey(v.workspace, v.effectKey);
      const claim = o.ledger.begin(key, { writeId: v.writeId, tool });
      if (claim.kind === "in_flight") return { outcome: "in_flight" };
      if (claim.kind === "recorded") return claim.answer;
      let out: Outcome;
      try {
        out = await dispatch({ effectKey: v.effectKey, writeId: v.writeId });
      } catch (err) {
        out = { outcome: "unknown", why: err instanceof Error ? err.message : String(err) };
      }
      o.ledger.finish(key, out);
      return out;
    },
    status(args: unknown): z.infer<typeof StatusAnswer> {
      const a = StatusArgs.parse(args);
      return o.ledger.status(ledgerKey(a.workspace, a.effectKey));
    },
  };
}

/** Whether an `Authorization` header carries the kernel's bearer for this adapter, compared in constant time. */
export function bearerOk(header: string | null | undefined, key: string): boolean {
  if (!key || !header?.startsWith("Bearer ")) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(header.slice(7)), h(key));
}
