import { endsSigned, fieldAt, writeDigest, type Connection } from "@aidenhq/core-sdk";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AgentId, AttemptId, Authority, TaskId, type AttemptRef, type WorkspaceId } from "../kinds/index.ts";
import type { Store } from "../store/index.ts";
import type { Executor } from "../writes/index.ts";
import type { CredentialStore } from "./credentials.ts";
import type { Credentials } from "./host-api.ts";
import type { Mcp, McpOutcome } from "./mcp.ts";
import type { Vault } from "./moddb.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { pointerGet, pushRequest, Rendered, targetOf, type PlanRequest } from "./render-check.ts";
import type { LoadedModule, Registry } from "./registry.ts";
import { capped, mcpText } from "./tools.ts";
import type { Workers } from "./workers.ts";

// The one signed write executor: [R:core.one-executor].

type Outcome = Awaited<ReturnType<Executor["execute"]>>;
type Deps = {
  store: Store;
  ws: WorkspaceId;
  registry: Registry;
  workers: Workers;
  mcp: Mcp;
  net: NetPolicy;
  // The header credentials every vendor call signs with, and the store that holds a path token's value.
  credentials: Credentials;
  creds: CredentialStore;
  // Holds the Web Push VAPID key.
  vault: Vault;
  timeoutOf(connection: string): number;
  // Foreign-runtime adapters' client (Task 8); absent, an adapter write fails before anything is sent.
  adapter?: Executor;
};

const Row = z.object({
  id: z.string(),
  task_id: z.string().nullable(),
  origin: z.object({ kind: z.string() }).loose().nullable(),
  // The attempt that claimed the send (the intent's own, a successor's, or a self-task's), and its standing.
  claimant: z.object({ agent: z.string(), task: z.string(), attempt: z.string(), fence: z.number(), authority: Authority }).nullable(),
  connection: z.string(),
  tool: z.string(),
  account: z.string().nullable(),
  args: z.unknown(),
  rendered: z.unknown(),
  digest: z.string(),
  effect_key: z.string(),
  authority: Authority,
  signed: z.object({ field: z.string(), signature: z.string() }).nullable(),
  offered: z.boolean(),
  drift: z.string().nullable(),
  signs: z.string().nullable(),
});
type Row = z.infer<typeof Row>;

// A request's body as it goes on the wire, by its declared Content-Type (the one encoding the render check decodes with);
// a text is an error that stops the request.
function encodeBody(req: PlanRequest, headers: Record<string, string>, fill: (v: unknown) => { value: unknown } | { missing: string }): Buffer | string | undefined {
  if (req.body_base64 !== undefined) {
    headers["content-type"] ??= "application/octet-stream";
    return Buffer.from(req.body_base64, "base64");
  }
  if (req.body === undefined) return undefined;
  const f = fill(req.body);
  if ("missing" in f) return `${f.missing} does not resolve to a value from an earlier response`;
  // The plan's own body decides the encoding, never the type a response reference resolved to: a text body is sent as text,
  // an object or array (a whole-body reference included) as JSON.
  if (typeof req.body === "string") {
    headers["content-type"] ??= "text/plain; charset=utf-8";
    return Buffer.from(String(f.value));
  }
  if ((headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    if (!isMap(f.value)) return "a form body is an object";
    return Buffer.from(new URLSearchParams(Object.entries(f.value).map(([k, v]) => [k, String(v)])).toString());
  }
  headers["content-type"] ??= "application/json";
  return Buffer.from(JSON.stringify(f.value));
}

const failed = (error: string): Outcome => ({ outcome: "failed", error });
const ToolAnswer = z.object({ content: z.array(z.unknown()) }).loose();
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The checks every transport runs before sending: the row hashes to its digest, and a signing tool's field ends with
// the signature recorded at intent (an owner's own action carries the owner's words, unsigned).
// A tool taken out of the catalog since (drift, a module change) is not sent.
function unsound(r: Row): string | undefined {
  if (!r.offered) return `${r.connection}.${r.tool} is no longer offered`;
  if (r.drift) return r.drift;
  if (writeDigest(r) !== r.digest) return "the stored request no longer matches what was authorized";
  const field = r.origin?.kind === "owner" ? null : (r.signs ?? r.signed?.field ?? null);
  if (field === null) return undefined;
  // Left out, the field is not sent, so it carries no signature; set, it must end with the one recorded at intent.
  if (fieldAt(r.args, field) === undefined && !r.signed) return undefined;
  const text = fieldAt(r.args, field);
  if (!r.signed || r.signed.field !== field || typeof text !== "string" || !endsSigned(r.signed.signature, text)) return `${field} does not end with the signature it was signed with`;
  return undefined;
}

// A vendor rejection the connection documents as changing nothing.
const noEffect = (c: Connection, o: { status?: number; error?: string }) =>
  (c.no_effect ?? []).some((n) => (n.status === undefined || (o.status !== undefined && n.status.includes(o.status))) && (n.error === undefined || (o.error !== undefined && new RegExp(n.error).test(o.error))));

/** One rule for an MCP write: only a documented no-effect rejection is `failed`; any other error after sending is
 *  `unknown`, because a vendor may act before it reports an error. */
function classifyMcp(c: Connection, r: McpOutcome): Outcome {
  switch (r.kind) {
    case "ok": {
      if (!ToolAnswer.safeParse(r.result).success) return { outcome: "unknown", why: "the vendor's answer is not a tool result" };
      if (!isMap(r.result) || r.result.isError !== true) return { outcome: "delivered", result: r.result };
      const text = mcpText(r.result);
      return noEffect(c, { error: text }) ? failed(text) : { outcome: "unknown", why: `the vendor reported an error after receiving the write: ${text.slice(0, 500)}` };
    }
    case "rpc_error":
      return r.code === -32602 || r.code === -32601 || noEffect(c, { error: r.message }) ? failed(`the vendor refused the write (${r.code}): ${r.message}`) : { outcome: "unknown", why: `the vendor answered ${r.code}: ${r.message}` };
    case "http":
      return r.status === 401 || r.status === 403 || noEffect(c, { status: r.status, error: r.body }) ? failed(`the vendor refused the write: ${r.status}`) : { outcome: "unknown", why: `the vendor answered ${r.status}` };
    case "too_big":
      return { outcome: "unknown", why: `the vendor's answer ran past ${r.bytes} bytes before it could be read` };
    case "session_ended":
      return { outcome: "unknown", why: "the vendor answered 404 on the session: it may or may not have acted" };
    case "not_sent":
      return failed(r.why);
    case "lost":
      return { outcome: "unknown", why: r.why };
    default: {
      const never: never = r;
      return never;
    }
  }
}

// The most a vendor's answer to one planned request may weigh, and the placeholder a plan writes where a `path_token`
// connection's token goes (`/bot<token>/sendMessage`): the executor fills it at send time, so it is stored nowhere.
const MAX_HTTP_REPLY = 8 * 1024 * 1024;
const PLAN_MS = 10 * 60_000;
const TOKEN_SLOT = "%3Ctoken%3E";
const REF = /^(\d+)#(\/.*)?$/;
const PushRow = z.object({ endpoint: z.string(), p256dh: z.string(), auth: z.string() });
const Vapid = z.object({ subject: z.string().min(1), publicKey: z.string().min(1), privateKey: z.string().min(1) });
const lower = (h: Record<string, string> | undefined) => Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

export function createExecutor(d: Deps): Executor {
  const owner = (connection: string): { m: LoadedModule; c: Connection } | undefined => {
    const m = d.registry.ownerOf(connection);
    const c = m?.manifest.connections?.[connection];
    return m && c ? { m, c } : undefined;
  };

  const load = async (id: string): Promise<Row | undefined> => {
    const { rows } = await d.store.pool.query(
      `select w.id, w.task_id, w.origin, w.connection, w.tool, w.account, w.args, w.rendered, w.digest, w.effect_key, w.authority, w.signed,
              t.tool is not null as offered, t.drift, t.signs,
              case when a.id is null then null else json_build_object('agent', a.agent_id, 'task', a.task_id, 'attempt', a.id, 'fence', a.fence, 'authority', a.authority) end as claimant
       from core.writes w
       left join core.tools t on t.workspace_id = w.workspace_id and t.connection = w.connection and t.tool = w.tool
       left join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.claimed_by
       where w.workspace_id = $1 and w.id = $2`,
      [d.ws, id],
    );
    return rows[0] ? Row.parse(rows[0]) : undefined;
  };

  // The credential store answers for the account the write was filed under, not for whichever is the default now: a
  // write whose account was removed (or replaced by another under the name `default`) is not sent as another.
  const accountGone = async (r: Row): Promise<string | undefined> => {
    if (!r.account) return undefined;
    const cred = await d.creds.get(r.connection, r.account).catch(() => undefined);
    return cred && cred.account !== r.account ? `${r.connection} no longer holds the account ${r.account} this write was filed under` : undefined;
  };

  const receipt = async (effectKey: string): Promise<{ result: unknown } | undefined> => {
    const { rows } = await d.store.pool.query("select result from core.module_receipts where workspace_id = $1 and effect_key = $2", [d.ws, effectKey]);
    return rows[0] ? { result: rows[0].result } : undefined;
  };

  // A module's own write tool, run in its worker as the write's attempt. Its answer is recorded with a kernel receipt
  // in one statement, so a restart proves it ran; a receipt already there is the result, and the tool never runs twice.
  // The attempt that claimed the send, as module code runs under it.
  const refOf = (r: Row): AttemptRef | undefined => {
    const c = r.claimant;
    return c ? { ws: d.ws, agent: AgentId.parse(c.agent), task: TaskId.parse(c.task), attempt: AttemptId.parse(c.attempt), fence: c.fence, authority: c.authority } : undefined;
  };
  const callOpts = (r: Row) => {
    const ref = refOf(r);
    return { ...(ref ? { ref } : {}), bound: { connection: r.connection, account: r.account ?? "default" } };
  };

  // A tool that declares `recheck`: its `hook:args` again, with the stored arguments, right before the first request. A
  // refusal, a failure or any change sends nothing; it only ever vetoes, so what is sent stays what was decided.
  async function recheck(r: Row, m: LoadedModule): Promise<string | undefined> {
    const out = await d.workers.invoke(m.name, "hook:args", { connection: r.connection, tool: r.tool, args: r.args, ...(r.account ? { account: r.account } : {}), recheck: true }, d.timeoutOf(r.connection), callOpts(r));
    if (!("ok" in out)) return `the last check before sending could not run, so nothing was sent: ${out.why}`;
    if (isMap(out.value) && typeof out.value.refuse === "string") return `no longer allowed, so nothing was sent: ${out.value.refuse}`;
    if (isMap(out.value) && "args" in out.value && !isDeepStrictEqual(out.value.args, r.args)) return "what this write does changed since it was decided, so nothing was sent: ask for it again";
    return undefined;
  }

  // A delivered http write, told to its module (`hook:delivered`) with the task the write is on (never the claimant's,
  // which may be a self-task resuming it) so it can record what the vendor made (a PR's number). Awaited; a failure is
  // logged and changes nothing about the delivery.
  async function delivered(r: Row, m: LoadedModule, result: unknown): Promise<void> {
    const out = await d.workers.invoke(m.name, "hook:delivered", { connection: r.connection, tool: r.tool, args: r.args, result, task: r.task_id }, d.timeoutOf(r.connection), callOpts(r));
    if (!("ok" in out) && out.error !== "no_handler") console.error(`executor: ${r.connection}.${r.tool}'s hook:delivered failed: ${out.why}`);
  }

  async function worker(r: Row, m: LoadedModule): Promise<Outcome> {
    const done = await receipt(r.effect_key);
    if (done) return { outcome: "delivered", result: capped(done.result, r) };
    const ref = refOf(r);
    const out = await d.workers.invoke(m.name, `tool:${r.connection}.${r.tool}`, r.args, d.timeoutOf(r.connection), {
      ...(ref ? { ref } : {}),
      bound: { connection: r.connection, account: r.account ?? "default" },
      execute: { effectKey: r.effect_key },
    });
    if (!("ok" in out)) {
      // Refused before its handler started; anything after that (a throw, a timeout, a restart) may have acted.
      return out.error === "refused" || out.error === "no_handler" ? failed(out.why) : { outcome: "unknown", why: out.why };
    }
    const { rows } = await d.store.pool.query(
      `insert into core.module_receipts (workspace_id, effect_key, result) values ($1, $2, $3)
       on conflict (workspace_id, effect_key) do update set effect_key = excluded.effect_key returning result`,
      [d.ws, r.effect_key, JSON.stringify(out.value ?? null)],
    );
    return { outcome: "delivered", result: capped(rows[0]?.result ?? null, r) };
  }

  // The `http` arm: the stored requests, in order, with the credential, to the connection's own hosts. No worker runs
  // here, so what is sent is exactly what was reviewed. Nothing sent yet and a documented no-effect rejection of the first
  // request are `failed`; once any request has left, every other trouble is `unknown` and nothing is sent again.
  async function http(r: Row, c: Connection): Promise<Outcome> {
    const rendered = Rendered.safeParse(r.rendered);
    if (!rendered.success || c.transport.kind !== "http") return failed(`${r.connection} sends a rendered request, and this write has none`);
    const auth = c.transport.auth;
    let headers: Record<string, string> = {};
    let token: string | undefined;
    if (auth !== "none") {
      const have = "path_token" in auth ? (await d.creds.get(r.connection, r.account ?? undefined).catch(() => undefined))?.value : await d.credentials.headers({ connection: r.connection, account: r.account ?? "default" }).catch(() => undefined);
      if (!have) return failed(`${r.connection} has no credential for account ${r.account ?? "default"}: connect it in Settings → Connections`);
      if (typeof have === "string") token = have;
      else headers = have;
    }
    // A vendor's error text may echo the path it was called at.
    const redact = (t: string) => (token ? t.split(token).join("<redacted>").split(encodeURIComponent(token)).join("<redacted>") : t);
    const answers: unknown[] = [];
    const sent: number[] = [];
    const refValue = (ref: string): unknown => {
      const m = REF.exec(ref);
      const at = m ? Number(m[1]) : -1;
      return at >= 0 && at < answers.length ? pointerGet(answers[at], m?.[2] ?? "") : undefined;
    };
    const fillBody = (v: unknown): { value: unknown } | { missing: string } => {
      if (Array.isArray(v)) {
        const out: unknown[] = [];
        for (const x of v) {
          const f = fillBody(x);
          if ("missing" in f) return f;
          out.push(f.value);
        }
        return { value: out };
      }
      if (isMap(v)) {
        const keys = Object.keys(v);
        if (keys.length === 1 && keys[0] === "$ref" && typeof v.$ref === "string") {
          const got = refValue(v.$ref);
          return got === undefined ? { missing: v.$ref } : { value: got };
        }
        const out: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) {
          const f = fillBody(x);
          if ("missing" in f) return f;
          out[k] = f.value;
        }
        return { value: out };
      }
      return { value: v };
    };
    // Trouble with request `i` before it left: nothing was sent when it is the first.
    const stopped = (i: number, why: string): Outcome => (sent.length === 0 ? failed(redact(why)) : { outcome: "unknown", why: redact(`request ${i} was not sent: ${why}`), sent });
    const requests = rendered.data.requests;
    // One budget for the whole plan, under the time after which an unanswered claim is reconciled as abandoned.
    const deadline = Date.now() + PLAN_MS;
    for (const [i, req] of requests.entries()) {
      let url: URL;
      let body: Buffer | undefined;
      let method: string;
      // The credential's headers win over anything a request carries.
      const out: Record<string, string> = {};
      if ("webpush" in req) {
        // Only the subscription's own endpoint and keys, from the kernel's rows, and VAPID alone: never the connection's headers.
        const { rows } = await d.store.pool.query("select endpoint, p256dh, auth from core.push_subscriptions where workspace_id = $1 and id = $2", [d.ws, req.webpush.subscription]);
        const sub = PushRow.safeParse(rows[0]);
        if (!sub.success) return stopped(i, `no push subscription ${req.webpush.subscription}`);
        const raw = d.vault.get("vapid.json");
        const key = Vapid.safeParse(raw ? (() => { try { return JSON.parse(raw); } catch { return undefined; } })() : undefined);
        if (!key.success) return stopped(i, "web push has no VAPID key in the vault");
        let built: ReturnType<typeof pushRequest>;
        try {
          built = pushRequest(req.webpush, sub.data, key.data);
        } catch (err) {
          return stopped(i, `the push could not be built: ${err instanceof Error ? err.message : String(err)}`);
        }
        url = new URL(built.url);
        if (url.protocol !== "https:" && !(d.net.allowHttp && url.protocol === "http:")) return stopped(i, `${url.origin} is not https`);
        method = "POST";
        Object.assign(out, built.headers);
        body = built.body;
      } else {
        const t = targetOf(c, req, { allowHttp: d.net.allowHttp, ref: (ref) => { const v = refValue(ref); return typeof v === "string" || typeof v === "number" ? String(v) : undefined; } });
        if (typeof t === "string") return stopped(i, t);
        url = t;
        if (token !== undefined) url.pathname = url.pathname.replace(TOKEN_SLOT, encodeURIComponent(token).replace(/%3A/gi, ":"));
        method = req.method;
        Object.assign(out, { accept: "application/json" }, lower(req.headers), lower(headers));
        const encoded = encodeBody(req, out, fillBody);
        if (typeof encoded === "string") return stopped(i, encoded);
        body = encoded;
      }
      const budget = deadline - Date.now();
      if (budget <= 0) return stopped(i, "the write ran past its time budget");
      // The body's length is the kernel's: a DELETE with a body is framed like any other.
      if (body) out["content-length"] = String(body.length);
      let left = false;
      let res: Awaited<ReturnType<NetPolicy["request"]>>;
      try {
        res = await d.net.request(url, { method, headers: out, ...(body ? { body } : {}), timeoutMs: Math.min(d.timeoutOf(r.connection), budget), maxBytes: MAX_HTTP_REPLY, onConnect: () => (left = true) });
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (!left) return stopped(i, why);
        sent.push(i);
        return { outcome: "unknown", why: redact(`request ${i} may have been received, and no answer came: ${why}`), sent };
      }
      sent.push(i);
      const text = res.body.toString("utf8");
      if (res.status < 200 || res.status > 299) {
        // Redacted before it is cut, so a token cut in two can't slip through.
        const shown = redact(text).slice(0, 300);
        if (i === 0 && (res.status === 401 || res.status === 403 || noEffect(c, { status: res.status, error: text }))) return failed(`the vendor refused the write: ${res.status} ${shown}`);
        return { outcome: "unknown", why: `the vendor answered ${res.status} to request ${i}: ${shown}`, sent };
      }
      try {
        answers.push(JSON.parse(text));
      } catch {
        answers.push(text);
      }
    }
    return { outcome: "delivered", result: JSON.parse(redact(JSON.stringify(capped(answers.at(-1) ?? null, r)))) };
  }

  // An http write whose answer was lost: the owning module's `hook:status` may read the vendor for this write's own mark
  // (a merge commit's trailer, say). Only its `delivered` or `failed` counts; no handler, an error or anything else is
  // unknown, and a changed row proves nothing.
  const StatusAnswer = z.union([z.strictObject({ state: z.literal("delivered"), result: z.unknown().optional() }), z.strictObject({ state: z.enum(["failed", "unknown"]) })]);
  async function proven(effectKey: string, m: LoadedModule): ReturnType<NonNullable<Executor["status"]>> {
    const { rows } = await d.store.pool.query("select id from core.writes where workspace_id = $1 and effect_key = $2", [d.ws, effectKey]);
    const r = rows[0] ? await load(String(rows[0].id)) : undefined;
    if (!r || writeDigest(r) !== r.digest) return "unknown";
    const out = await d.workers.invoke(m.name, "hook:status", { connection: r.connection, tool: r.tool, args: r.args, rendered: r.rendered }, d.timeoutOf(r.connection), {
      bound: { connection: r.connection, account: r.account ?? "default" },
    });
    const a = "ok" in out ? StatusAnswer.safeParse(out.value) : undefined;
    if (!a?.success) return "unknown";
    if (a.data.state !== "delivered") return a.data.state;
    const result = capped(a.data.result ?? null, r);
    // A proven write is told to its module like a confirmed one, whichever path proved it.
    await delivered(r, m, result);
    return { state: "delivered", result };
  }

  return {
    async execute(w) {
      const r = await load(w.writeId);
      if (!r) return failed("no such write in this workspace");
      if (r.connection !== w.connection || r.tool !== w.tool) return failed("the write names another tool than its record");
      const o = owner(r.connection);
      if (!o) return failed(`no loaded module serves ${r.connection}`);
      const bad = unsound(r) ?? (await accountGone(r));
      if (bad) return failed(bad);
      const call = { ws: w.ws, writeId: w.writeId, connection: r.connection, tool: r.tool, ...(r.account ? { account: r.account } : {}), args: r.args, ...(r.rendered !== null ? { rendered: r.rendered } : {}), effectKey: r.effect_key };
      switch (o.c.transport.kind) {
        case "mcp":
        {
          const out = classifyMcp(o.c, await d.mcp.request(r.connection, r.account ?? "default", "tools/call", { name: r.tool, arguments: r.args }, { write: true }));
          return out.outcome === "delivered" ? { outcome: "delivered", result: capped(out.result, r) } : out;
        }
        case "worker":
          return worker(r, o.m);
        case "adapter":
          return d.adapter ? d.adapter.execute(call) : failed(`${r.connection} is an adapter connection, and no adapter client is wired in this build`);
        case "http": {
          const m = o.m.bundle ? o.m : undefined;
          if (m && o.c.sends[r.tool]?.recheck) {
            const bad = await recheck(r, m);
            if (bad) return failed(bad);
          }
          let out = await http(r, o.c);
          if (out.outcome === "unknown" && m) {
            // A lost answer the module can prove delivered (its own mark at the vendor) is delivered now. Anything else
            // stays unknown: a request just sent may still be landing, so "not there yet" proves nothing.
            const proof = await proven(r.effect_key, m).catch(() => "unknown" as const);
            if (typeof proof === "object") return { outcome: "delivered", result: proof.result };
          }
          if (out.outcome === "delivered" && m) await delivered(r, m, out.result);
          return out;
        }
        default: {
          const never: never = o.c.transport;
          return never;
        }
      }
    },
    async status(w) {
      // Another workspace's write is not this executor's to prove.
      if (w.ws !== d.ws) return "unknown";
      // A receipt proves a module's own write whatever has become of the module since.
      const done = await receipt(w.effectKey);
      if (done) return { state: "delivered" as const, result: capped(done.result, { connection: w.connection, tool: "result" }) };
      const o = owner(w.connection);
      if (o?.c.transport.kind === "adapter" && d.adapter?.status) return d.adapter.status(w);
      if (o?.c.transport.kind === "http" && o.m.bundle) return proven(w.effectKey, o.m);
      // A vendor MCP server cannot prove what it received.
      return "unknown";
    },
  };
}
