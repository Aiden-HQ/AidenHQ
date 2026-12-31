import { Envelope, WebhookResult, type Json } from "@aidenhq/core-sdk";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Http } from "../http/index.ts";
import type { ListenEnd } from "../kinds/telemetry.ts";
import { errText, type Refusal, refuse, type SourceKey, WorkspaceId, log } from "../kinds/index.ts";
import { CHUNK, commitPage, disposition, serialPage, type Guard } from "./commit.ts";
import { owe, reconcileScopes, writesOf, type LoadedSource, type SourcesDeps, type SourceWebhook } from "./pass.ts";
import type { Vault } from "./schema.ts";

// A webhook delivery's body limit: Slack's largest event payloads fit well inside it.
const WEBHOOK_MAX = 1024 * 1024;

// Pushed sources: verified webhooks and held vendor connections (`listen`) under a lease. Every delivery goes through
// `push`: the module's `webhook(envelope)` maps it, the kernel binds the account, and the page transaction commits it
// before anything is acknowledged.

export type PushDeps = Pick<SourcesDeps, "store" | "calls" | "needs" | "now" | "attests" | "source">;
export type Via = "listen" | "webhook" | "replay";

const WEBHOOK_MS = 30_000;
const LEASE_MS = 60_000;
const RENEW_MS = 20_000;
// A push commits through the workspace's page lane, so its own waits stay bounded: a lock a reconcile or a pass holds
// cannot park the lane for every source in the workspace.
const PUSH_LOCK_MS = 30_000;
const PUSH_STATEMENT_MS = 2 * 60_000;
const SLACK_TOLERANCE_S = 300;
// Request headers never handed to module code.
const PRIVATE_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"]);


async function refused(deps: Pick<PushDeps, "store">, ws: WorkspaceId, source: string, why: "signature" | "installation" | "account", detail: Record<string, Json>) {
  await deps.store.tx((tx) => disposition(tx, ws, source, { outcome: "refused", why, detail }, { kind: "source" }));
}

// One delivery: mapped by the module, bound to an account the kernel accepts, committed in pages of at most CHUNK items.
// A listen or replay commits only to the account it was given; a webhook only to an existing account of this source
// (and, on a route that names one, that account). Nothing is acknowledged unless every chunk committed.
export async function push(deps: PushDeps, ws: WorkspaceId, key: { source: string; account?: string }, envelope: unknown, o: { via: Via; holder?: string; alive?: () => boolean }): Promise<{ committed: true } | Refusal> {
  const src = deps.source(key.source);
  if (!src) return refuse("unknown_source", `source ${key.source} is not loaded`);
  const env = Envelope.safeParse(envelope);
  if (!env.success) return refuse("invalid", `the envelope did not parse: ${env.error.issues[0]?.message ?? "invalid"}`);
  if (o.via !== "webhook" && key.account === undefined) return refuse("account", "a listen or replay push names its account");
  let guard: Guard;
  if (o.via === "listen") {
    if (!o.holder) return refuse("superseded", "a listen push carries its lease holder");
    guard = { kind: "push", holder: o.holder, ...(o.alive ? { alive: o.alive } : {}) };
  } else guard = { kind: o.via };
  let raw: unknown;
  try {
    raw = await deps.calls.webhook(src, env.data, WEBHOOK_MS);
  } catch (err) {
    return refuse("failed", `the module's webhook failed: ${errText(err).slice(0, 500)}`);
  }
  const answer = WebhookResult.safeParse(raw);
  if (!answer.success) return refuse("failed", `the module's webhook answered something that is not a delivery: ${answer.error.issues[0]?.message ?? "invalid"}`);
  const name = src.decl.name;
  if ("reject" in answer.data) {
    await refused(deps, ws, name, "installation", { via: o.via });
    return refuse("installation", "the payload is for an installation this instance does not hold");
  }
  const a = answer.data;
  const named = key.account === undefined || a.account === key.account;
  const known = named && (await deps.store.pool.query("select 1 from core.source_accounts where workspace_id = $1 and source = $2 and account = $3", [ws, name, a.account])).rowCount === 1;
  if (!known) {
    await refused(deps, ws, name, "account", { via: o.via, named: a.account, ...(key.account === undefined ? {} : { expected: key.account }) });
    return refuse("account", `the delivery names account ${a.account}, which is not ${key.account === undefined ? `an account of source ${name}` : key.account}`);
  }
  if (a.defer) {
    try {
      const missing = (await deps.store.pool.query(
        "select v.scope from unnest($4::text[]) as v(scope) where not exists (select 1 from core.source_scopes sc where sc.workspace_id = $1 and sc.source = $2 and sc.account = $3 and sc.scope = v.scope)",
        [ws, name, a.account, a.defer.scopes],
      )).rows;
      if (missing.length) {
        const reconciled = await reconcileScopes(deps, ws, name, a.account);
        if (reconciled) return reconciled;
      }
      const from = a.defer.from === undefined ? undefined : new Date(a.defer.from);
      const owed = await owe(deps, ws, name, a.account, a.defer.scopes, from === undefined ? {} : { from });
      if (owed) return owed;
    } catch (err) {
      return refuse("failed", `the deferred read could not be scheduled: ${errText(err).slice(0, 500)}`);
    }
  }
  const full: SourceKey = { source: name, connection: src.connection, account: a.account, scope: a.scope };
  try {
    for (let i = 0; i === 0 || i < a.items.length; i += CHUNK) {
      const last = i + CHUNK >= a.items.length;
      const items = a.items.slice(i, i + CHUNK);
      const out = await serialPage(
        deps.store,
        ws,
        () =>
          deps.store.tx(async (tx) => {
            await tx.query(`set local statement_timeout = '${PUSH_STATEMENT_MS} ms'`);
            await tx.query(`set local lock_timeout = '${PUSH_LOCK_MS} ms'`);
            return commitPage(tx, ws, full, { items, done: true, ...(last && a.position !== undefined ? { position: a.position } : {}), ...(last && a.state ? { state: a.state } : {}) }, guard, {
              decl: src.decl,
              attests: deps.attests(src.connection),
              writes: await writesOf(deps, tx, ws, src),
              now: deps.now(),
            });
          }),
        PUSH_LOCK_MS,
      );
      if ("kind" in out) return out;
      if (last) break;
    }
  } catch (err) {
    return refuse("failed", `the page did not commit: ${errText(err).slice(0, 500)}`);
  }
  return { committed: true };
}

// Captured envelopes through the same entry as live ones (the shadow week): they commit while the account is not live.
export async function replayEnvelopes(deps: PushDeps, ws: WorkspaceId, key: { source: string; account: string }, envelopes: unknown[]): Promise<({ committed: true } | Refusal)[]> {
  const out: ({ committed: true } | Refusal)[] = [];
  for (const e of envelopes) out.push(await push(deps, ws, key, e, { via: "replay" }));
  return out;
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

// Slack's `v0` signature over the raw bytes, with its timestamp within 300 s of the kernel's clock.
function slackVerified(secret: string, raw: Buffer, headers: Headers, nowMs: number): boolean {
  const ts = headers.get("x-slack-request-timestamp") ?? "";
  const sig = headers.get("x-slack-signature") ?? "";
  if (!/^\d{1,12}$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > SLACK_TOLERANCE_S) return false;
  return same(`v0=${createHmac("sha256", secret).update(`v0:${ts}:`).update(raw).digest("hex")}`, sig);
}

// A hex HMAC-SHA256 of the raw body in the declared header, with or without a `sha256=` prefix.
function hmacVerified(secret: string, raw: Buffer, given: string | null): boolean {
  if (!given) return false;
  return same(createHmac("sha256", secret).update(raw).digest("hex"), given.startsWith("sha256=") ? given.slice(7) : given);
}

type Parsed = { envelope: unknown } | { challenge: string } | { bad: string };

// Runs only after the signature held. Slack's three request kinds become the envelopes Socket Mode carries; any other
// scheme hands over its JSON (or form) body with the request's headers.
function envelopeOf(wh: SourceWebhook, raw: Buffer, headers: Headers): Parsed {
  const text = raw.toString("utf8");
  const form = (headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded");
  try {
    if (!form) {
      const body: unknown = JSON.parse(text);
      const b = z.object({ type: z.string(), challenge: z.string().optional() }).safeParse(body);
      if (wh.challenge === "slack-url-verification" && b.success && b.data.type === "url_verification" && b.data.challenge !== undefined) return { challenge: b.data.challenge };
      if (wh.verify.scheme === "hmac-sha256") return { envelope: { type: "json", payload: body, headers: Object.fromEntries([...headers].filter(([k]) => !PRIVATE_HEADERS.has(k))) } };
      if (b.success && b.data.type === "event_callback") return { envelope: { type: "events_api", payload: body } };
      return { bad: "not an Events API callback" };
    }
    const params = new URLSearchParams(text);
    if (wh.verify.scheme === "hmac-sha256") return { envelope: { type: "form", payload: Object.fromEntries(params), headers: Object.fromEntries([...headers].filter(([k]) => !PRIVATE_HEADERS.has(k))) } };
    if (params.has("command")) return { envelope: { type: "slash_commands", payload: Object.fromEntries(params) } };
    const payload = params.get("payload");
    if (payload !== null) {
      const p: unknown = JSON.parse(payload);
      return { envelope: { type: "interactive", payload: p } };
    }
    return { bad: "neither a slash command nor an interaction" };
  } catch {
    return { bad: "the body did not parse" };
  }
}

// `secret`: the module secret a webhook verifies with, read from the vault by the module host (its one owner).
type WebhookDeps = PushDeps & { ws: WorkspaceId; secret(module: string, name: string): string | undefined; loaded(): LoadedSource[] };

// One verified route per source that declares a webhook: its manifest path, or `/hooks/<source>/<account>`. The
// signature is checked over the raw bytes with the module's vault secret before anything is parsed or module code runs;
// 200 only after the commit.
export function mountWebhooks(http: Http, deps: WebhookDeps): void {
  const taken = new Map<string, string>();
  for (const src of deps.loaded()) {
    const wh = src.webhook;
    if (!wh) continue;
    const name = src.decl.name;
    const path = wh.path ?? `/hooks/${name}/:account`;
    // Two sources declaring one path: the first keeps it and the other's webhook stays off, loudly.
    const first = taken.get(path);
    if (first !== undefined) {
      log("error", "sources", `${name}'s webhook path ${path} is already ${first}'s; its webhook is off`);
      continue;
    }
    taken.set(path, name);
    // A path the listener already serves (a claim refuses it first; this is the net) turns this webhook off, never the boot.
    try {
      http.route(
        "POST",
        path,
        async (req, params) => {
          const raw = Buffer.from(await req.arrayBuffer());
          const secret = deps.secret(src.module, wh.verify.secret);
          const ok = secret !== undefined && secret !== "" && (wh.verify.scheme === "slack-v0" ? slackVerified(secret, raw, req.headers, deps.now().getTime()) : hmacVerified(secret, raw, req.headers.get(wh.verify.header)));
          if (!ok) {
            await refused(deps, deps.ws, name, "signature", { scheme: wh.verify.scheme, ...(secret ? {} : { note: "the signing secret is not set" }) });
            return new Response("unauthorized", { status: 401 });
          }
          const parsed = envelopeOf(wh, raw, req.headers);
          if ("challenge" in parsed) return new Response(parsed.challenge, { status: 200, headers: { "content-type": "text/plain" } });
          if ("bad" in parsed) return new Response(parsed.bad, { status: 400 });
          const r = await push(deps, deps.ws, { source: name, ...(params.account === undefined ? {} : { account: params.account }) }, parsed.envelope, { via: "webhook" });
          if (!("kind" in r)) return new Response("ok", { status: 200 });
          if (r.code === "installation" || r.code === "account") return new Response("forbidden", { status: 403 });
          log("error", "sources", `webhook for ${name} not committed: ${r.why}`);
          return new Response("not committed", { status: 500 });
        },
        { maxBody: WEBHOOK_MAX },
      );
    } catch (err) {
      log("error", "sources", `${name}'s webhook path ${path} is not available; its webhook is off`, err);
    }
  }
}

// Telemetry's count of the listeners that ended without being asked to (lifecycle/telemetry-health.ts); a kernel stop is never one.
type ListenEndObserver = (source: string, reason: ListenEnd) => void;
let listenEnded: ListenEndObserver | undefined;
export function observeListenEnds(fn: ListenEndObserver | undefined): void {
  listenEnded = fn;
}
// The module host's own word for how the call ended (runtime/sources.ts). A lease another runtime took is counted by the keeper.
function endOf(err: unknown): ListenEnd {
  const how = z.object({ invoke: z.enum(["worker_restarted", "timeout", "cancelled"]) }).safeParse(err).data?.invoke;
  return how === "cancelled" ? "replaced" : (how ?? "failed");
}

export type Listeners = { readonly holder: string; pass(): Promise<void>; stop(): Promise<void> };
type Held = { ws: WorkspaceId; src: LoadedSource; account: string; ctrl: AbortController; position: string | null; done: Promise<void> };
const Candidate = z.object({ workspace_id: WorkspaceId, source: z.string(), account: z.string() });

// The lease keeper: one live `listen` per source account across every runtime. Each pass renews the leases this
// runtime holds (a lease it cannot renew is lost and its `listen` cancelled at once) and takes free or expired ones of
// live, connected accounts whose source listens. Expiry only lets another runtime take a lease: its holder keeps it, however
// late the renewal, until the row names someone else. A `listen` that ends (a worker restart) gives its lease back, so the
// next pass, here or elsewhere, starts it again.
export function startListeners(deps: PushDeps & { loaded(): LoadedSource[] }, o: { holder?: string } = {}): Listeners {
  const holder = o.holder ?? randomUUID();
  const held = new Map<string, Held>();
  const keyOf = (ws: string, source: string, account: string) => `${ws}\u0000${source}\u0000${account}`;
  let stopped = false;

  const release = (h: Held) =>
    deps.store.pool
      .query("update core.source_accounts set lease_holder = null, lease_until = null where workspace_id = $1 and source = $2 and account = $3 and lease_holder = $4", [h.ws, h.src.decl.name, h.account, holder])
      .then(() => undefined);

  const lose = async (k: string, h: Held) => {
    if (held.get(k) !== h) return;
    held.delete(k);
    // A listener that ends cannot report its own health again (host calls need a live call), so the module's degraded row is
    // cleared here, before the call is cancelled. A listener still running says it again on its next pass.
    await deps.store.pool.query("delete from core.module_health where workspace_id = $1 and module = $2", [h.ws, h.src.module]).catch((err: unknown) => log("error", "sources", `could not clear the health of ${h.src.module}`, err));
    h.ctrl.abort();
    await release(h);
  };

  const start = (k: string, h: Omit<Held, "done">) => {
    const entry: Held = { ...h, done: Promise.resolve() };
    held.set(k, entry);
    entry.done = deps.calls
      .listen(h.src, h.account, { holds: () => held.get(k) === entry, signal: h.ctrl.signal, position: h.position })
      .then(
        () => undefined,
        (err: unknown) => {
          if (!h.ctrl.signal.aborted && !stopped) listenEnded?.(h.src.decl.name, endOf(err));
          if (!h.ctrl.signal.aborted) log("error", "sources", `listen of ${h.src.decl.name}/${h.account} ended`, err);
        },
      )
      .then(() => lose(k, entry))
      .catch((err: unknown) => log("error", "sources", `releasing the lease of ${h.src.decl.name}/${h.account} failed`, err));
  };

  const tick = async () => {
    if (stopped) return;
    const now = deps.now();
    const until = new Date(now.getTime() + LEASE_MS);
    for (const [k, h] of [...held]) {
      const r = await deps.store.pool.query(
        `update core.source_accounts a set lease_until = $5 from core.connections c
         where a.workspace_id = $1 and a.source = $2 and a.account = $3 and a.lease_holder = $4 and a.live and a.disconnected_at is null
           and c.workspace_id = a.workspace_id and c.name = $6 and (c.status = 'connected' or c.outage_since is not null)`,
        [h.ws, h.src.decl.name, h.account, holder, until, h.src.connection],
      );
      if (r.rowCount === 1) continue;
      // Another runtime took an account that is still wanted. A disconnect or a switch-off is not a loss.
      const taken = await deps.store.pool.query("select 1 from core.source_accounts where workspace_id = $1 and source = $2 and account = $3 and lease_holder is distinct from $4 and live and disconnected_at is null", [h.ws, h.src.decl.name, h.account, holder]);
      if (taken.rowCount && held.get(k) === h) listenEnded?.(h.src.decl.name, "lease");
      await lose(k, h);
    }
    const listening = deps.loaded().filter((s) => s.listen);
    if (!listening.length) return;
    const { rows } = await deps.store.pool.query(
      `select a.workspace_id, a.source, a.account from core.source_accounts a
       join unnest($1::text[], $2::text[]) as l(source, connection) on l.source = a.source
       join core.connections c on c.workspace_id = a.workspace_id and c.name = l.connection and (c.status = 'connected' or c.outage_since is not null)
       where a.live and a.disconnected_at is null and (a.lease_holder is null or a.lease_until <= $3 or a.lease_holder = $4)`,
      [listening.map((s) => s.decl.name), listening.map((s) => s.connection), now, holder],
    );
    for (const c of rows.map((x) => Candidate.parse(x))) {
      const k = keyOf(c.workspace_id, c.source, c.account);
      const src = deps.source(c.source);
      if (held.has(k) || !src || stopped) continue;
      const took = await deps.store.pool.query(
        `update core.source_accounts set lease_holder = $4, lease_until = $5
         where workspace_id = $1 and source = $2 and account = $3 and live and disconnected_at is null
           and (lease_holder is null or lease_until <= $6 or lease_holder = $4)
         returning position`,
        [c.workspace_id, c.source, c.account, holder, until, now],
      );
      // The connection resumes from the last position a committed push reached.
      const position = z.string().nullable().catch(null).parse(took.rows[0]?.position);
      if (took.rowCount === 1) start(k, { ws: c.workspace_id, src, account: c.account, ctrl: new AbortController(), position });
    }
  };

  let chain: Promise<void> = Promise.resolve();
  const pass = () => {
    const p = chain.then(tick);
    chain = p.catch(() => undefined);
    return p;
  };
  const keep = () => void pass().catch((err: unknown) => log("error", "sources", "the lease keeper failed", err));
  const timer = setInterval(keep, RENEW_MS);
  // The first pass at once: a listen (a doorbell) is up as the kernel starts, not a renewal period later.
  keep();
  return {
    holder,
    pass,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await chain;
      const all = [...held];
      await Promise.all(all.map(([k, h]) => lose(k, h)));
      await Promise.all(all.map(([, h]) => h.done));
    },
  };
}
