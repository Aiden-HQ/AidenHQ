// The adapter's side of a signed send [R:core.adapter-signed-sends]: `verifySend` checks the kernel's authorization,
// `effectLedger` remembers each effect key, and `adapterGuard` wraps every write handler with both. Transport-agnostic
// (any MCP server library) on Node built-ins, zod and canonicalize, so an adapter under any licence, on Node or Bun, can use it.
import { createHash, createPublicKey, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { argsDigest } from "./json.ts";
import { endsSigned, fieldAt, signedFieldsIn } from "./signature.ts";

export { argsDigest, canonicalJson, writeDigest } from "./json.ts";

/** The MCP `params._meta` key the kernel's authorization travels in. */
export const AUTH_META = "aidenhq/auth";
/** The reserved read tool every adapter answers from its ledger. */
export const STATUS_TOOL = "aidenhq_status";
/** The reserved read tool that names the account the adapter is signed in as now: `{ account: string | null }`. */
export const ACCOUNT_TOOL = "aidenhq_account";
export const AccountAnswer = z.strictObject({ account: z.string().nullable() });
// Pairing: how the owner links their own account to an adapter (a QR scanned in the vendor's app, a code typed there, a
// two-step password). The adapter owns the vendor's session; the kernel only relays these calls, so a login code or
// password goes to the adapter and nowhere else. They are reserved tool names, never in a manifest's tool lists, so no agent reaches them.
export const PAIR_START_TOOL = "aidenhq_pair_start";
export const PAIR_STATUS_TOOL = "aidenhq_pair_status";
export const PAIR_SUBMIT_TOOL = "aidenhq_pair_submit";
export const PAIR_CANCEL_TOOL = "aidenhq_pair_cancel";
/** The adapter signs the account out at the vendor and forgets the session. */
export const UNPAIR_TOOL = "aidenhq_unpair";
/** What the owner is to do next: scan `value` as a QR code, type `value` in the vendor's app, or give the password. */
export const PairStep = z.strictObject({ kind: z.enum(["qr", "code", "password_needed"]), value: z.string().max(4096).optional(), label: z.string().max(200).optional(), hint: z.string().max(200).optional() });
export type PairStep = z.infer<typeof PairStep>;
/** `phone`: link by a code typed in the vendor's app for this number, instead of a QR code. */
export const PairStartArgs = z.strictObject({ phone: z.string().min(1).max(20).optional() });
/** `expires_in` seconds the step stays good, `interval` seconds between status reads. */
export const PairStarted = PairStep.extend({ expires_in: z.number().int().positive().optional(), interval: z.number().int().positive().optional() });
export type PairStarted = z.infer<typeof PairStarted>;
export const PairStatus = z.strictObject({
  state: z.enum(["waiting", "linked", "failed"]),
  /** While waiting: the current step (a QR code refreshes; after a wrong password the step asks again and `why` says so). */
  step: PairStep.optional(),
  /** Once linked: the same account `aidenhq_account` answers. */
  account: z.string().optional(),
  why: z.string().max(500).optional(),
});
export type PairStatus = z.infer<typeof PairStatus>;
export const PairSubmitArgs = z.strictObject({ value: z.string().min(1).max(256) });
/** How long an authorization stays valid, in milliseconds. */
export const SEND_AUTH_TTL_MS = 300_000;
// Room for every field at its limit, the signature in 4-byte characters, after base64url.
const MAX_TOKEN = 16_384;

const text = z.string().min(1).max(512);
/**
 * What the kernel authorizes. `exp` is epoch milliseconds. `signature` is the exact text the tool's signed field must
 * end with (the template rendered for the write's signer): the template is a live setting the adapter cannot know.
 * `owner` marks the owner's own action (a setup button), whose signed field carries the owner's words unsigned.
 * `account` is the adapter session the write was approved for: the adapter refuses it once it is signed in as another account.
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
  account: text.optional(),
});
export type SendAuth = z.infer<typeof SendAuth>;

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

export type VerifyRefusal = "unsigned" | "bad_signature" | "altered" | "expired" | "no_agent_signature" | "wrong_account";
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
export function verifySend(pub: KeyObject, call: { tool: string; args: unknown; meta: unknown }, o: { workspace: string; connection: string; signs?: string; account?: string | undefined; now: number }): Verified {
  const token = tokenOf(call.meta);
  if (typeof token !== "string" || !token) return { ok: false, why: "unsigned" };
  if (token.length > MAX_TOKEN) return { ok: false, why: "bad_signature" };
  const auth = SendAuth.safeParse(payloadOf(sendAuthKey(pub), token));
  if (!auth.success) return { ok: false, why: "bad_signature" };
  const a = auth.data;
  if (a.workspace !== o.workspace || a.connection !== o.connection || a.tool !== call.tool) return { ok: false, why: "altered" };
  if (o.now >= a.exp) return { ok: false, why: "expired" };
  // A write approved for one account never goes out from another (the owner relinked while it waited for review).
  if (a.account !== undefined && a.account !== o.account) return { ok: false, why: "wrong_account" };
  // Arguments with no canonical form (a lone surrogate) can't match any digest the kernel signed.
  const digest = (() => {
    try {
      return argsDigest(call.args);
    } catch {
      return undefined;
    }
  })();
  if (digest !== a.digest) return { ok: false, why: "altered" };
  if (o.signs !== undefined && !a.owner) {
    const at = signedFieldsIn(call.args, o.signs);
    if (!at.length || at.some((p) => { const t = fieldAt(call.args, p); return typeof t !== "string" || !a.signature.trim() || !endsSigned(a.signature, t); })) return { ok: false, why: "no_agent_signature" };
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
  z.object({ outcome: z.literal("refused"), why: z.enum(["unsigned", "bad_signature", "altered", "expired", "no_agent_signature", "wrong_account", "refused"]), reason: z.string().optional() }),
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
export function adapterGuard(o: { workspace: string; connection: string; publicKey: KeyObject | string; ledger: EffectLedger; /** The account the adapter is signed in as now, when it knows. */ account?: () => string | undefined; now?: () => number }) {
  const pub = sendAuthKey(o.publicKey);
  const now = o.now ?? Date.now;
  return {
    async send(tool: string, decl: SendDecl, call: { args: unknown; meta: unknown }, dispatch: (v: { effectKey: string; writeId: string }) => Promise<Outcome>): Promise<SendAnswer> {
      if ("refuse" in decl) return { outcome: "refused", why: "refused", reason: decl.refuse };
      const v = verifySend(pub, { tool, args: call.args, meta: call.meta }, { workspace: o.workspace, connection: o.connection, ...("signs" in decl ? { signs: decl.signs } : {}), account: o.account?.(), now: now() });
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
    /** The account the adapter is signed in as now (the same the guard checks a write against). */
    account: (): string | undefined => o.account?.(),
    status(args: unknown): z.infer<typeof StatusAnswer> {
      const a = StatusArgs.parse(args);
      return o.ledger.status(ledgerKey(a.workspace, a.effectKey));
    },
  };
}

/**
 * The adapter's pacing of its writes as the owner's own account (a chat service limits an account that sends too fast): at most
 * `capPerHour` actions an hour in all and one per chat every `gapMs`, kept in a SQLite file so a restart does not forget them.
 * `take` is synchronous: call it right before the vendor call. It answers the refusal's words, or undefined and the action is counted.
 */
export function sendPacer(path: string, o: { capPerHour: number; gapMs: number; now?: () => number }) {
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; create table if not exists sends (at integer not null, chat text not null, account text not null default '')");
  // A file written before pacing was kept per account: its rows have no account and count against every account until the hour is out.
  if (!z.array(z.object({ name: z.string() })).parse(db.prepare("pragma table_info(sends)").all()).some((c) => c.name === "account")) db.exec("alter table sends add column account text not null default ''");
  const now = o.now ?? Date.now;
  const q = {
    prune: db.prepare("delete from sends where at <= ?"),
    recent: db.prepare("select at from sends where account in (?, '') order by at"),
    last: db.prepare("select max(at) as at from sends where account in (?, '') and chat = ?"),
    add: db.prepare("insert into sends (at, chat, account) values (?, ?, ?)"),
  };
  const when = (t: number) => new Date(t).toISOString();
  return {
    /** `account`: the account being paced, so a newly linked account does not inherit the previous one's hour. */
    take(chat: string, account = ""): string | undefined {
      const t = now();
      q.prune.run(t - 3_600_000);
      const recent = z.array(z.object({ at: z.number() })).parse(q.recent.all(account));
      if (recent.length >= o.capPerHour) return `Send cap reached (${o.capPerHour} an hour): try again after ${when(recent[0]!.at + 3_600_000)}.`;
      const last = z.object({ at: z.number().nullable() }).parse(q.last.get(account, chat)).at;
      if (last !== null && t - last < o.gapMs) return `Send cap reached (one action per chat every ${o.gapMs / 1000} s): try again after ${when(last + o.gapMs)}.`;
      q.add.run(t, chat, account);
      return undefined;
    },
    close: () => db.close(),
  };
}

/**
 * The instant a pacer refusal names, when it is the per-chat gap's words: waiting that short inside a run is reasonable. The
 * hourly cap and any other refusal answer undefined (a run does not wait an hour), as do words that carry no instant.
 */
export function pacedUntil(refusal: string): Date | undefined {
  const m = /^Send cap reached \(one action per chat every [0-9.]+ s\): try again after (\S+)\.$/.exec(refusal.trim());
  const at = m ? Date.parse(m[1]!) : Number.NaN;
  return Number.isNaN(at) ? undefined : new Date(at);
}

/** Whether an `Authorization` header carries the kernel's bearer for this adapter, compared in constant time. */
export function bearerOk(header: string | null | undefined, key: string): boolean {
  if (!key || !header?.startsWith("Bearer ")) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(header.slice(7)), h(key));
}

/** The queue's table, for the adapter's store to create (`db.exec(UPDATES_TABLE)`): one definition for every adapter. */
export const UPDATES_TABLE = "create table if not exists updates (seq integer primary key autoincrement, body text not null)";

/**
 * The adapter's update queue for the module's source, in the adapter's own SQLite file: ingest `push`es normalized updates, the
 * `<service>_updates` tool answers `page(after, limit)`. The cursor is the last seq a page ended at. A source passes it back only after
 * the kernel committed it, so a read with `after` is also the acknowledgement and rows up to it go; a repeat read answers the same page.
 * Seqs are never reused (AUTOINCREMENT), so a cursor never points at other rows; one ahead of anything the queue held (its file was
 * replaced) answers `reset` and the source starts over.
 */
export function updateFeed(db: DatabaseSync) {
  const q = {
    add: db.prepare("insert into updates (body) values (?)"),
    trim: db.prepare("delete from updates where seq <= ?"),
    page: db.prepare("select seq, body from updates where seq > ? order by seq limit ?"),
    head: db.prepare("select coalesce((select seq from sqlite_sequence where name = 'updates'), 0) as head"),
  };
  const Row = z.object({ seq: z.number(), body: z.string() });
  const stored = (seq: number, body: string): { seq: number } & Record<string, unknown> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { seq, invalid: "the stored update is not JSON" };
    }
    const obj = z.record(z.string(), z.unknown()).safeParse(parsed);
    // `invalid` is the adapter's own marker: a stored body never carries one through.
    return obj.success ? { ...obj.data, invalid: undefined, seq } : { seq, invalid: "the stored update is not a JSON object" };
  };
  const head = () => z.object({ head: z.number() }).parse(q.head.get()).head;
  // Callers parked in `wait`: each push rings them all. A push may sit in a transaction that rolls back, so a ring reads the head
  // only once the push's synchronous transaction has ended (a macrotask later), and a head that did not move keeps waiting.
  const waiters = new Set<() => void>();
  return {
    push: (update: unknown): void => {
      q.add.run(JSON.stringify(update));
      for (const ring of [...waiters]) setImmediate(ring);
    },
    /**
     * The doorbell (`<service>_wait`): the queue's head as soon as it differs from `after` (a push, or a replaced file's lower head),
     * else at `ms` or `signal`. It reads nothing and trims nothing, so the source's cursor stays the only reader.
     */
    wait(after: number | undefined, ms: number, signal?: AbortSignal): Promise<number> {
      const now = head();
      if (after === undefined || now !== after || signal?.aborted) return Promise.resolve(now);
      return new Promise((resolve) => {
        const end = () => {
          clearTimeout(timer);
          waiters.delete(ring);
          signal?.removeEventListener("abort", end);
          resolve(head());
        };
        const ring = () => {
          // A ring queued before the wait ended (an abort, an earlier ring) finds itself gone and reads nothing.
          if (waiters.has(ring) && head() !== after) end();
        };
        const timer = setTimeout(end, ms);
        waiters.add(ring);
        signal?.addEventListener("abort", end, { once: true });
      });
    },
    page(after: number, limit: number): { updates: unknown[]; next: string; reset?: true } {
      const h = head();
      if (after > h) return { updates: [], next: String(h), reset: true };
      q.trim.run(after);
      const rows = z.array(Row).parse(q.page.all(after, limit));
      // A body that is not a JSON object comes back as `{ seq, invalid }` on its trusted sequence, so one corrupt row never fails the page.
      return { updates: rows.map((r) => stored(r.seq, r.body)), next: String(rows.at(-1)?.seq ?? after) };
    },
  };
}
