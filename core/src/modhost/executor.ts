import { serialQueue } from "./serial.ts";
import { endsSigned, fieldAt, Outside, signedFieldsIn, writeDigest, type Connection } from "@aidenhq/core-sdk";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AgentId, AttemptId, type AttemptRef, Authority, errText, isMap, type Refusal, TaskId, type WorkspaceId, log } from "../kinds/index.ts";
import { principalNow } from "../policy/index.ts";
import type { Store } from "../store/index.ts";
import type { Executor, ResumeCheck } from "../writes/index.ts";
import { appOf, LACKED, lacks, planNeed, type AppMints } from "./app-account.ts";
import type { CredentialStore } from "./credentials.ts";
import { TOKEN_SLOT } from "./host-api.ts";
import type { Mcp, McpOutcome } from "./mcp.ts";
import type { Vault } from "./moddb.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { SignInUnavailable } from "./oauth.ts";
import { appToken, credentialFor, writeAnswered, type Credentials, type Sent } from "./outbound.ts";
import { redactText, redactValue, secretsOf } from "./redact.ts";
import { pointerGet, pushRequest, REF, Rendered, targetOf, type PlanRequest } from "./plan-check.ts";
import { CONNECTIONS_PAGE, TOOL_MS, type ResolvedConnection } from "./connection.ts";
import type { LoadedModule, Registry } from "./registry.ts";
import { ownerOnly } from "./setup.ts";
import { capBytes, mcpText, servedBy } from "./tools.ts";
import { OWNER_CALL, type Workers } from "./workers.ts";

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
  // The install's Apps, for writes filed as a connection's account `app`.
  mints?: AppMints;
  // Holds the Web Push VAPID key.
  vault: Vault;
  // The board's own origin: a refusal that names an optional scope links the connection's Connect dialog.
  board?: string;
  // Foreign-runtime adapters' client (Task 8); absent, an adapter write fails before anything is sent.
  adapter?: Executor;
  // Saves a vendor-issued value as the module's secret (a send's `save`).
  saveSecret?(module: string, name: string, value: string): Promise<{ ok: true } | Refusal>;
};

const ModuleOrigin = z.object({ kind: z.literal("module"), module: z.string(), agent: z.string(), app: z.string().optional() }).loose();
const Row = z.object({
  id: z.string(),
  task_id: z.string().nullable(),
  origin: z.object({ kind: z.string() }).loose().nullable(),
  state: z.string(),
  outcome: z.unknown(),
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
  outside: Outside.nullish(),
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

// `unreached`: the refusal proves this connection's identity could not reach the destination (a `reach` no_effect, or no credential).
const failed = (error: string, unreached?: boolean): Outcome => ({ outcome: "failed", error, ...(unreached ? { unreached: true as const } : {}) });

/** A 4xx answer to a write's first request is a definite refusal: the vendor read the request and declined it. Not 408 (the
 *  request may still be in flight), 409 (a conflict with work that may be landing) or 429 (retry later). */
const definiteRefusal = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;

// A module's write tool answers `{ ok: false, ... }` when it did not do what was asked. Its words (`error`, `detail` or `why`)
// matching a refusal its connection documents as changing nothing (`no_effect`: an app busy with another deploy, a path its API
// does not grant) make the write `failed`, in those words; any other `ok: false` may have acted (a run still going) and stays
// as answered.
function refusedAnswer(c: Connection | undefined, v: unknown): string | undefined {
  if (!c || !isMap(v) || v.ok !== false) return undefined;
  const words = [v.error, v.detail, v.why].find((x): x is string => typeof x === "string" && x.trim() !== "");
  if (words === undefined || !(c.no_effect ?? []).some((n) => n.status === undefined && n.error !== undefined && new RegExp(n.error).test(words))) return undefined;
  const rest = Object.fromEntries(Object.entries(v).filter(([k]) => !["ok", "error", "detail", "why"].includes(k)));
  // Cut on a whole character: the write's outcome is JSON, which refuses half a surrogate pair.
  return Object.keys(rest).length ? `${words} ${Array.from(JSON.stringify(rest)).slice(0, 1_000).join("")}` : words;
}
const ToolAnswer = z.object({ content: z.array(z.unknown()) }).loose();

// The checks every transport runs before sending: the row hashes to its digest, and a signing tool's field ends with
// the signature recorded at intent (an owner's own action carries the owner's words, unsigned).
// A tool taken out of the catalog since (drift, a module change) is not sent.
function unsound(r: Row): string | undefined {
  if (!r.offered) return `${r.connection}.${r.tool} is no longer offered`;
  if (r.drift) return r.drift;
  if (writeDigest(r) !== r.digest) return "the stored request no longer matches what was authorized";
  const field = r.origin?.kind === "owner" ? null : (r.signs ?? r.signed?.field ?? null);
  if (field === null) return undefined;
  // Left out, the field is not sent, so it carries no signature; set, each text in it must end with the one recorded at intent.
  const at = signedFieldsIn(r.args, field);
  if (!at.length && !r.signed) return undefined;
  // Recorded with no signature: filed as the owner's own sign-in on a repository he listed (never as an App), its words as written.
  if (r.signed?.field === field && r.signed.signature === "" && !appOf(r.account)) return undefined;
  const bad = at.find((p) => { const text = fieldAt(r.args, p); return typeof text !== "string" || !r.signed || !endsSigned(r.signed.signature, text); });
  if (!r.signed || r.signed.field !== field || !at.length || bad !== undefined) return `${bad ?? field} does not end with the signature it was signed with`;
  return undefined;
}

// A vendor rejection the connection documents as changing nothing.
const matched = (c: Connection, o: { status?: number; error?: string }) =>
  (c.no_effect ?? []).filter((n) => (n.status === undefined || (o.status !== undefined && n.status.includes(o.status))) && (n.error === undefined || (o.error !== undefined && new RegExp(n.error).test(o.error))));
const noEffect = (c: Connection, o: { status?: number; error?: string }) => matched(c, o).length > 0;
// The documented refusal also proves the identity could not reach the destination.
const reach = (c: Connection, o: { status?: number; error?: string }) => matched(c, o).some((n) => n.reach === true);

/** One rule for an MCP write: only a documented no-effect rejection is `failed`; any other error after sending is
 *  `unknown`, because a vendor may act before it reports an error. */
function classifyMcp(c: Connection, r: McpOutcome): Outcome {
  switch (r.kind) {
    case "ok": {
      if (!ToolAnswer.safeParse(r.result).success) return { outcome: "unknown", why: "the vendor's answer is not a tool result" };
      if (!isMap(r.result) || r.result.isError !== true) return { outcome: "delivered", result: r.result };
      const text = mcpText(r.result);
      return noEffect(c, { error: text }) ? failed(text, reach(c, { error: text })) : { outcome: "unknown", why: `the vendor reported an error after receiving the write: ${text.slice(0, 500)}` };
    }
    case "rpc_error":
      return r.code === -32602 || r.code === -32601 || noEffect(c, { error: r.message }) ? failed(`the vendor refused the write (${r.code}): ${r.message}`, reach(c, { error: r.message })) : { outcome: "unknown", why: `the vendor answered ${r.code}: ${r.message}` };
    case "http":
      return definiteRefusal(r.status) || noEffect(c, { status: r.status, error: r.body }) ? failed(`the vendor refused the write: ${r.status}`, reach(c, { status: r.status, error: r.body })) : { outcome: "unknown", why: `the vendor answered ${r.status}` };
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
const PushRow = z.object({ endpoint: z.string(), p256dh: z.string(), auth: z.string() });
const Vapid = z.object({ subject: z.string().min(1), publicKey: z.string().min(1), privateKey: z.string().min(1) });
const lower = (h: Record<string, string> | undefined) => Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

export function createExecutor(d: Deps): Executor {
  const owner = (connection: string) => servedBy(d.registry, connection);
  const timeoutOf = (connection: string) => d.registry.connection(connection)?.timeoutMs ?? TOOL_MS;

  const load = async (id: string): Promise<Row | undefined> => {
    const { rows } = await d.store.pool.query(
      `select w.id, w.task_id, w.origin, w.state, w.outcome, w.connection, w.tool, w.account, w.args, w.rendered, w.digest, w.effect_key, w.authority, w.signed,
              t.tool is not null as offered, t.drift, t.signs,
              -- A capability call under a bound policy carries its request facts, read from the stored write (never the run's word).
              case when p.id is null or p.kind = 'background' or w.capability_version is null then null else json_build_object(
                'principal', p.principal, 'offer', case when p.offer is null then null else json_build_object('name', p.offer, 'version', p.offer_version) end,
                'capability', json_build_object('name', w.connection || '.' || w.tool, 'version', w.capability_version), 'policy', p.id, 'ask', w.ask_id,
                'release', coalesce(t.outside->>'release', 'requester_only')) end as outside,
              case when a.id is null then null else json_build_object('agent', a.agent_id, 'task', a.task_id, 'attempt', a.id, 'fence', a.fence, 'authority', a.authority) end as claimant
       from core.writes w
       left join core.tools t on t.workspace_id = w.workspace_id and t.connection = w.connection and t.tool = w.tool
       left join core.attempts a on a.workspace_id = w.workspace_id and a.id = w.claimed_by
       left join core.request_policies p on p.workspace_id = w.workspace_id and p.id = w.policy_id
       where w.workspace_id = $1 and w.id = $2`,
      [d.ws, id],
    );
    if (!rows[0]) return undefined;
    const r = Row.parse(rows[0]);
    // Who asks, as of this send: never the principal stored when the policy was admitted.
    const o = r.outside;
    return o ? { ...r, outside: { ...o, principal: await d.store.tx((tx) => principalNow(tx, d.ws, o.policy)) } } : r;
  };

  // The credential store answers for the account the write was filed under, not for whichever is the default now: a
  // write whose account was removed (or replaced by another under the name `default`) is not sent as another.
  const accountGone = async (r: Row): Promise<string | undefined> => {
    if (!r.account) return undefined;
    // An outage here is the answer: throw it so the write stops after this one refresh sequence, not a second one.
    const cred = await d.creds.get(r.connection, r.account).catch((err: unknown) => {
      if (err instanceof SignInUnavailable) throw err;
      return undefined;
    });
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
  const callOpts = (r: Row, m: LoadedModule) => {
    const ref = refOf(r);
    // A module's own write outside an attempt acts as the agent it was filed for; the owner's own press (a module page) as the owner.
    const filed = ModuleOrigin.safeParse(r.origin);
    const by = filed.success ? { module: filed.data.module, agent: filed.data.agent, ...(filed.data.app ? { app: filed.data.app } : {}) } : r.origin?.kind === "owner" ? { module: m.name, agent: OWNER_CALL } : undefined;
    return { ...(ref ? { ref } : by ? { by } : {}), bound: { connection: r.connection, account: r.account ?? "default" }, ...(r.outside ? { outside: r.outside } : {}) };
  };

  // Writes of one `serial` group: each one's recheck and send finish before the next one's recheck starts.
  const inSerial = serialQueue();

  // A tool that declares `recheck`: its `hook:args` again, with the stored arguments and the plan it is about to send, right
  // before the first request. A refusal, a failure or any change sends nothing; it only ever vetoes, so what is sent stays
  // what was decided.
  async function recheck(r: Row, m: LoadedModule): Promise<string | undefined> {
    const out = await d.workers.invoke(m.name, "hook:args", { connection: r.connection, tool: r.tool, args: r.args, ...(r.rendered !== null ? { rendered: r.rendered } : {}), ...(r.account ? { account: r.account } : {}), recheck: true }, timeoutOf(r.connection), callOpts(r, m));
    if (!("ok" in out)) return `the last check before sending could not run, so nothing was sent: ${out.why}`;
    if (isMap(out.value) && typeof out.value.refuse === "string") return `no longer allowed, so nothing was sent: ${out.value.refuse}`;
    if (isMap(out.value) && "args" in out.value && !isDeepStrictEqual(out.value.args, r.args)) return "what this write does changed since it was decided, so nothing was sent: ask for it again";
    return undefined;
  }

  // A delivered http write, told to its module (`hook:delivered`) with the task the write is on (never the claimant's,
  // which may be a self-task resuming it) so it can record what the vendor made (a PR's number). Awaited; a failure is
  // logged and changes nothing about the delivery.
  async function delivered(r: Row, m: LoadedModule, result: unknown): Promise<void> {
    const out = await d.workers.invoke(m.name, "hook:delivered", { connection: r.connection, tool: r.tool, args: r.args, result, task: r.task_id }, timeoutOf(r.connection), callOpts(r, m));
    if (!("ok" in out) && out.error !== "no_handler") log("error", "executor", `${r.connection}.${r.tool}'s hook:delivered failed: ${out.why}`);
  }

  async function answered(r: Row, answer: { status: number; headers: Record<string, string>; body: string; path: string }): Promise<void> {
    const m = d.registry.connection(r.connection)?.module;
    if (!m?.bundle) return;
    // The answer names the write's own arguments too, so a module can release what that write claimed (never another's).
    const out = await d.workers.invoke(m.name, "hook:answered", { connection: r.connection, tool: r.tool, args: r.args, ...answer }, timeoutOf(r.connection), callOpts(r, m));
    if (!("ok" in out) && out.error !== "no_handler") log("error", "executor", `${r.connection}.${r.tool}'s hook:answered failed: ${out.why}`);
  }

  async function worker(r: Row, m: LoadedModule, c: Connection): Promise<Outcome> {
    const done = await receipt(r.effect_key);
    if (done) return workerOutcome(done.result, r, c);
    const out = await d.workers.invoke(m.name, `tool:${r.connection}.${r.tool}`, r.args, timeoutOf(r.connection), {
      ...callOpts(r, m),
      execute: { effectKey: r.effect_key },
    });
    if (!("ok" in out)) {
      // Refused before anything was sent (no handler, or the module threw the SDK's `Refused`); any other throw, a timeout or a restart may have acted.
      return out.error === "refused" || out.error === "no_handler" ? failed(out.why) : { outcome: "unknown", why: out.why };
    }
    const { rows } = await d.store.pool.query(
      `insert into core.module_receipts (workspace_id, effect_key, result) values ($1, $2, $3)
       on conflict (workspace_id, effect_key) do update set effect_key = excluded.effect_key returning result`,
      [d.ws, r.effect_key, JSON.stringify(out.value ?? null)],
    );
    return workerOutcome(rows[0]?.result ?? null, r, c);
  }

  // A worker's recorded answer as the write's outcome: its refusal failed, anything else delivered.
  function workerOutcome(result: unknown, r: Pick<Row, "connection" | "tool">, c: Connection): Outcome {
    const refused = refusedAnswer(c, result);
    return refused === undefined ? { outcome: "delivered", result: capBytes(result, r) } : failed(refused);
  }

  // A push for a stored subscription: only its own endpoint and keys, from the kernel's rows, and VAPID alone, never the
  // connection's headers.
  async function buildPush(p: z.infer<typeof Rendered>["requests"][number] extends infer R ? (R extends { webpush: infer W } ? W : never) : never): Promise<{ url: URL; headers: Record<string, string>; body: Buffer } | string> {
    const { rows } = await d.store.pool.query("select endpoint, p256dh, auth from core.push_subscriptions where workspace_id = $1 and id = $2", [d.ws, p.subscription]);
    const sub = PushRow.safeParse(rows[0]);
    if (!sub.success) return `no push subscription ${p.subscription}`;
    const raw = d.vault.get("vapid.json");
    const key = Vapid.safeParse(raw ? (() => { try { return JSON.parse(raw); } catch { return undefined; } })() : undefined);
    if (!key.success) return "web push has no VAPID key in the vault";
    let built: ReturnType<typeof pushRequest>;
    try {
      built = pushRequest(p, sub.data, key.data);
    } catch (err) {
      return `the push could not be built: ${errText(err)}`;
    }
    const url = new URL(built.url);
    if (url.protocol !== "https:" && !(d.net.allowHttp && url.protocol === "http:")) return `${url.origin} is not https`;
    return { url, headers: built.headers, body: built.body };
  }

  // RFC 8030 / 8292: the push service refused the message (bad request, bad VAPID, too large, too many), so it was not
  // queued for the device.
  const PUSH_REFUSED = new Set([400, 401, 403, 413, 429]);

  // A notice to every device: each push stands alone, so one device that is gone (404/410, its subscription removed) or
  // down never makes the others' delivery uncertain. Delivered when any device took it; unknown when none did and one
  // may have; failed when none could have.
  async function pushes(r: Row, list: { webpush: Parameters<typeof buildPush>[0] }[]): Promise<Outcome> {
    let delivered = 0;
    let unsure = "";
    const why: string[] = [];
    // The whole fan-out keeps to the plan deadline, so it ends well inside the write's abandonment window.
    const deadline = Date.now() + PLAN_MS;
    for (const { webpush: p } of list) {
      if (Date.now() >= deadline) {
        why.push(`device ${p.subscription} was not tried: the push ran out of time`);
        continue;
      }
      const built = await buildPush(p);
      if (typeof built === "string") {
        why.push(built);
        continue;
      }
      const budget = deadline - Date.now();
      if (budget <= 0) {
        why.push(`device ${p.subscription} was not tried: the push ran out of time`);
        continue;
      }
      let left = false;
      try {
        const res = await d.net.request(built.url, { method: "POST", headers: { ...built.headers, "content-length": String(built.body.length) }, body: built.body, timeoutMs: Math.min(timeoutOf(r.connection), budget), maxBytes: MAX_HTTP_REPLY, onConnect: () => (left = true) });
        if (res.status >= 200 && res.status < 300) {
          delivered++;
          await d.store.pool.query("update core.push_subscriptions set last_ok = now() where workspace_id = $1 and id = $2", [d.ws, p.subscription]);
        } else if (res.status === 404 || res.status === 410) {
          await d.store.pool.query("delete from core.push_subscriptions where workspace_id = $1 and id = $2", [d.ws, p.subscription]);
          why.push(`device ${p.subscription} is gone (${res.status}) and was removed`);
        } else if (PUSH_REFUSED.has(res.status)) why.push(`device ${p.subscription} answered ${res.status}`);
        // Any other answer after the push left (a gateway's 502) may have been delivered.
        else unsure = `device ${p.subscription} answered ${res.status} after the push left`;
      } catch (err) {
        const msg = errText(err);
        if (left) unsure = `device ${p.subscription} may have received it: ${msg}`;
        else why.push(`device ${p.subscription}: ${msg}`);
      }
    }
    if (delivered) return { outcome: "delivered", result: { devices: delivered } };
    return unsure ? { outcome: "unknown", why: unsure } : failed(why.join("; ") || "no device to push to");
  }

  // The lists a read-back looks in: the one at `at`, or the one at `each` in every item of the array at `at`; undefined when the answer has none.
  const readBack = (answer: unknown, e: { at: string; each?: string | undefined; omitted?: "empty" | undefined }): unknown[][] | undefined => {
    // `omitted: "empty"`: an object that answers but leaves the list out holds none (Gmail drops an empty label list).
    const orEmpty = (x: unknown, v: unknown) => (v === undefined && e.omitted === "empty" && isMap(x) && Object.keys(x).length > 0 ? [] : v);
    const at = pointerGet(answer, e.at);
    const lists = e.each === undefined ? [orEmpty(answer, at)] : Array.isArray(at) ? at.map((x) => orEmpty(x, pointerGet(x, e.each ?? ""))) : [undefined];
    return lists.every(Array.isArray) && lists.length > 0 ? lists : undefined;
  };

  // The `http` arm: the stored requests, in order, with the credential, to the connection's own hosts. No worker runs
  // here, so what is sent is exactly what was reviewed. Nothing sent yet and a documented no-effect rejection of the first
  // request are `failed`; once any request has left, every other trouble is `unknown`. Only a later module proof may
  // resume the stored suffix it identifies as not applied.
  // `observed`: the answers to the sign-in's own requests, told to the module after the plan, so telling it never spends the plan's time.
  async function http(r: Row, { decl: c, auth }: ResolvedConnection, observed: Parameters<typeof answered>[1][], from = 0): Promise<Outcome> {
    const rendered = Rendered.safeParse(r.rendered);
    if (!rendered.success || c.transport.kind !== "http") return failed(`${r.connection} sends a rendered request, and this write has none`);
    let headers: Record<string, string> = {};
    let token: string | undefined;
    // The connection's own sign-in the requests carry (never the App's): what their answers say of its health.
    let signedIn: Sent | undefined;
    // A write filed as the App goes as the App or not at all: no answer here, nor GitHub's refusal later, sends it as the owner.
    const filedAs = appOf(r.account);
    const app = filedAs !== undefined ? planNeed(c, rendered.data.requests, d.mints) : undefined;
    // An App-only connection's write is always filed as its App.
    if (c.app?.only && filedAs === undefined) return failed(`${r.connection} is its App's alone, and this write was not filed as it, so nothing was sent`);
    if (filedAs !== undefined) {
      if (!app || !d.mints?.[app.identity] || !c.app) return failed(`${r.connection}'s App can't send this write, so nothing was sent`);
      const minted = await appToken(d.mints, app);
      if ("broken" in minted) return failed(`${r.connection}'s App can't be used, so nothing was sent: ${minted.broken}`);
      if ("none" in minted) return failed(`${r.connection}'s App no longer covers ${app.target} with what this write needs, so nothing was sent: ask for it again`);
      if (minted.app !== filedAs) return failed(`${r.connection}'s App was replaced since this write was filed, so nothing was sent: ask for it again`);
      headers = { authorization: `Bearer ${minted.token}` };
    } else if (auth.kind !== "none") {
      // An optional scope group this send needs: the grant is checked here, before the first request, because a module
      // cannot tell whether `drive.file` covers a Doc (the write's own 403 is the first reliable signal).
      const need = c.sends?.[r.tool]?.requires_scope;
      // A connection borrowing a sibling's sign-in is held to the scopes that sign-in granted.
      const signin = auth.kind === "credential" ? { name: auth.credential, auth: d.registry.connection(auth.credential)?.auth } : { name: r.connection, auth };
      if (need && signin.auth?.kind === "oauth") {
        const group = signin.auth.scopes.optional?.[need.group];
        const accounts = group ? await d.creds.accounts(r.connection) : [];
        const account = r.account && r.account !== "default" ? r.account : accounts.find((a) => a.isDefault)?.account;
        const saved = account !== undefined && accounts.some((a) => a.account === account);
        // A saved account whose scopes were never recorded cannot prove the group, so it reads as lacking it.
        const scopes = saved ? await d.creds.grantedScopes(r.connection, account) : undefined;
        if (group && saved && !group.every((scope) => (scopes ?? []).includes(scope))) {
          const label = signin.auth.scopes.labels?.[need.group];
          const has = label ? `${label}; ${group.join(", ")}` : group.join(", ");
          const link = d.board ? `${d.board}/#/connections?connect=${encodeURIComponent(signin.name)}` : undefined;
          return failed(`${signin.name}'s grant for account ${account} does not include the optional ${need.group} scope group (${has}), so nothing was sent: ${need.detail}. ${link ? `Connect ${signin.name}: ${link}` : `Connect ${signin.name} on ${CONNECTIONS_PAGE}`}`);
        }
      }
      // An outage reads as the vendor's sentence; only a missing sign-in sends the owner to reconnect.
      const missing = `${r.connection} has no credential for account ${r.account ?? "default"}: connect it on ${CONNECTIONS_PAGE}`;
      if (auth.kind === "path_token") {
        // Only a lookup that answered with no credential proves its absence; a store that failed proves nothing.
        let answered = true;
        try {
          const cred = await d.creds.get(r.connection, r.account ?? undefined);
          token = cred?.value;
          if (cred) signedIn = { headers: {}, account: cred.account, value: cred.value };
        } catch (err) {
          if (err instanceof SignInUnavailable) return failed(err.message);
          answered = false;
        }
        if (!token) return failed(missing, answered);
      } else {
        const cred = await credentialFor(d.credentials, { connection: r.connection, account: r.account ?? "default" });
        if ("outage" in cred) return failed(cred.outage);
        // Only a credential the store confirms absent proves the identity can't reach anyone; a store that failed proves nothing.
        if ("missing" in cred) return failed(missing, cred.error === undefined);
        headers = cred.headers;
        signedIn = cred;
      }
    }
    // A vendor's answer or error text may echo the path it was called at, or the credential headers it was sent.
    const secrets = secretsOf(headers, [token]);
    const redact = (t: string) => redactText(t, secrets);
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
    const stopped = (i: number, why: string): Outcome => (sent.length === 0 ? failed(redact(why)) : { outcome: "unknown", why: redact(`request ${i} was not sent: ${why}`), sent, notAppliedFrom: i });
    // A push plan's requests are all pushes (a plan is requests or a push, never both).
    const pushList = rendered.data.requests.flatMap((q) => ("webpush" in q ? [q] : []));
    if (pushList.length) return pushes(r, pushList);
    const requests = rendered.data.requests.flatMap((q) => ("webpush" in q ? [] : [q]));
    for (let i = 0; i < from; i++) answers.push(undefined);
    // One budget for the whole plan, under the time after which an unanswered claim is reconciled as abandoned.
    const deadline = Date.now() + PLAN_MS;
    // Read-backs with `excludes` describe a two-sided change (adds `includes`, removes `excludes`), so they are judged together:
    // only every read-back showing neither side applied proves the write left nothing. A resume starts only before the first
    // read-back, so every read-back of the write is judged in this one pass.
    let readBacks = 0;
    let unapplied = 0;
    let unappliedWhy: string | undefined;
    for (const [i, req] of requests.entries()) {
      if (i < from) continue;
      // The credential's headers win over anything a request carries.
      const out: Record<string, string> = {};
      const t = targetOf(c, req, { allowHttp: d.net.allowHttp, ref: (ref) => { const v = refValue(ref); return typeof v === "string" || typeof v === "number" ? String(v) : undefined; } });
      if (typeof t === "string") return stopped(i, t);
      const url = t;
      // The path as planned, before a path token fills it: what a module may be shown.
      const planned = url.pathname;
      if (token !== undefined) url.pathname = url.pathname.replace(TOKEN_SLOT, encodeURIComponent(token).replace(/%3A/gi, ":"));
      const method = req.method;
      Object.assign(out, { accept: "application/json" }, lower(req.headers), lower(headers));
      const body = encodeBody(req, out, fillBody);
      if (typeof body === "string") return stopped(i, body);
      const budget = deadline - Date.now();
      if (budget <= 0) return stopped(i, "the write ran past its time budget");
      // The body's length is the kernel's: a DELETE with a body is framed like any other.
      if (body) out["content-length"] = String(body.length);
      let left = false;
      let res: Awaited<ReturnType<NetPolicy["request"]>>;
      const sentAt = Date.now();
      let status: number | undefined;
      try {
        res = await d.net.request(url, { method, headers: out, ...(body ? { body } : {}), timeoutMs: Math.min(timeoutOf(r.connection), budget), maxBytes: MAX_HTTP_REPLY, onConnect: () => (left = true), onResponse: (st) => void (status = st) });
      } catch (err) {
        await writeAnswered(d.credentials, r.connection, signedIn, status, sentAt);
        const why = errText(err);
        if (!left) return stopped(i, why);
        sent.push(i);
        return { outcome: "unknown", why: redact(`request ${i} may have been received, and no answer came: ${why}`), sent };
      }
      sent.push(i);
      await writeAnswered(d.credentials, r.connection, signedIn, res.status, sentAt);
      const text = res.body.toString("utf8");
      // An answer to the sign-in's own request may name or clear a need the module tracks; the App's answers are its own.
      if (!app) observed.push({ status: res.status, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, redact(v)])), body: res.status >= 200 && res.status < 300 ? "" : redact(text).slice(0, 4000), path: planned });
      if (res.status < 200 || res.status > 299) {
        // Redacted before it is cut, so a token cut in two can't slip through.
        const shown = redact(text).slice(0, 300);
        // A refused App reads its installation again before the next filing chooses who sends.
        if (app && (res.status === 401 || res.status === 403)) d.mints?.[app.identity]?.forget(app.target);
        // A token short of a permission is told once per target (the next such write is refused when filed), in words that name what is missing.
        if (app && i === 0 && LACKED.test(`${res.status} ${text}`)) {
          d.mints?.[app.identity]?.refused?.(app.target, app.permissions, app.operation);
          return failed(`the vendor refused the write: ${res.status} ${shown} (${lacks(app)})`);
        }
        const nothingChanged = definiteRefusal(res.status) || noEffect(c, { status: res.status, error: text });
        if (i === 0 && nothingChanged) return failed(`the vendor refused the write: ${res.status} ${shown}`, reach(c, { status: res.status, error: text }));
        return { outcome: "unknown", why: `the vendor answered ${res.status} to request ${i}: ${shown}`, sent, ...(nothingChanged ? { notAppliedFrom: i } : {}) };
      }
      // A refusal some vendors send with a success status: only a `no_effect` that names that status and its body's pattern.
      const refusals = (c.no_effect ?? []).filter((n) => n.status?.includes(res.status) && n.error !== undefined && new RegExp(n.error).test(text));
      if (refusals.length) {
        const shown = redact(text).slice(0, 300);
        return i === 0 ? failed(`the vendor refused the write: ${shown}`, refusals.some((n) => n.reach === true)) : { outcome: "unknown", why: `the vendor refused request ${i} after earlier ones took effect: ${shown}`, sent, notAppliedFrom: i };
      }
      // A success status is proof only when the body says so, for a vendor that declares how it does.
      if (c.delivered && !new RegExp(c.delivered).test(text)) return { outcome: "unknown", why: `the vendor's answer to request ${i} does not say it acted: ${redact(text).slice(0, 300)}`, sent };
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        answer = text;
      }
      answers.push(answer);
      // A read-back after the write: a list that does not hold what the write should have left proves the vendor answered success
      // and changed nothing, so the write failed (never delivered) and may be asked again; an answer with no such list proves
      // nothing, and the write stays unknown, as any trouble after a request left. With `excludes`, a list showing only part of
      // the two-sided change (TRASH beside INBOX, say) leaves the write unknown, and all read-backs are judged before failing it.
      if (req.expect) {
        const lists = readBack(answer, req.expect);
        if (lists === undefined) return { outcome: "unknown", why: redact(`the read-back after request ${i} did not answer as expected: ${req.expect.why}`), sent };
        const { includes, excludes, why } = req.expect;
        if (excludes === undefined) {
          if (!lists.some((l) => l.includes(includes))) return failed(redact(why));
        } else {
          const states = lists.map((l) => {
            const added = l.includes(includes);
            const removed = !l.includes(excludes);
            return added && removed ? "applied" : !added && !removed ? "no-effect" : "inconclusive";
          });
          const state = states.every((s) => s === "applied") ? "applied" : states.every((s) => s === "no-effect") ? "no-effect" : "inconclusive";
          if (state === "inconclusive") return { outcome: "unknown", why: redact(`the read-back after request ${i} shows the write may have applied in part: ${why}`), sent };
          readBacks++;
          if (state === "no-effect") {
            unapplied++;
            unappliedWhy ??= redact(why);
          }
        }
      }
    }
    // Every read-back of a two-sided change showing neither side applied proves the write left nothing; a mix of applied and
    // no-effect targets proves it applied in part, so the write stays unknown.
    if (unapplied > 0) {
      const why = unappliedWhy ?? "the write did not apply";
      if (unapplied === readBacks) return failed(why);
      return { outcome: "unknown", why: redact(`the read-backs show the write applied only in part: ${why}`), sent };
    }
    // A tool that declares `keep` stores only those fields of the answer (an app's new secrets are never recorded).
    const { rows: kept } = await d.store.pool.query("select sends->'keep' as keep from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [d.ws, r.connection, r.tool]);
    const keep = z.array(z.string()).safeParse(kept[0]?.keep);
    // A read-back's answer is proof for the verdict, not the write's result: the result is the last request that wrote.
    const wrote = requests.findLastIndex((q) => q.expect === undefined);
    const last = answers[wrote] ?? null;
    // A field the tool saves becomes the module's secret on the owner's own press; a failed save is reported, never fails the delivered write.
    const mod = d.registry.connection(r.connection)?.module;
    const unsaved: { secret: string; why: string }[] = [];
    if (r.origin?.kind === "owner" && mod) {
      for (const [at, secret] of Object.entries(c.sends[r.tool]?.save ?? {})) {
        const value = pointerGet(last, at);
        if (typeof value !== "string" || !value) continue;
        try {
          const saved = await d.saveSecret?.(mod.name, secret, value);
          if (saved && "kind" in saved) unsaved.push({ secret, why: saved.why });
        } catch (err) {
          unsaved.push({ secret, why: errText(err) });
        }
      }
    }
    const answer = keep.success ? Object.fromEntries(keep.data.flatMap((k) => (isMap(last) && Object.hasOwn(last, k) ? [[k, last[k]]] : []))) : last;
    // A plan's `report` joins the vendor's answer (an empty one, as Gmail's batchModify gives, is just the report).
    const report = rendered.data.report;
    const said = report ? { ...(isMap(answer) ? answer : answer === null || answer === "" ? {} : { answer }), ...report } : answer;
    const result = redactValue(capBytes(said, r), secrets);
    return { outcome: "delivered", result: unsaved.length ? { ...(isMap(result) ? result : { answer: result }), unsaved } : result };
  }

  // An http write whose answer was lost: the owning module's `hook:status` may read the vendor for this write's own mark
  // (a merge commit's trailer, say). It may also name the approved remaining request to resume when it has proved the
  // earlier requests landed; the executor sends only that stored suffix, then requires fresh proof before settling delivered.
  // No handler, an error or anything else is unknown, and a changed row proves nothing.
  const StatusAnswer = z.union([
    z.strictObject({ state: z.literal("delivered"), result: z.unknown().optional() }),
    z.strictObject({ state: z.enum(["failed", "unknown", "unsupported"]) }),
    z.strictObject({ state: z.literal("resume"), from: z.number().int().min(1).max(50) }),
  ]);
  const hasRef = (v: unknown): boolean => (Array.isArray(v) ? v.some(hasRef) : isMap(v) ? typeof v.$ref === "string" || Object.values(v).some(hasRef) : false);
  // The first request index from which every remaining request is known not to have taken effect: it never left, or
  // the vendor answered with a definite refusal. A lost answer, a 5xx or an abandoned claim may still be in flight.
  // Outcomes recorded before the field existed are read from the kernel's own send reason.
  const NotApplied = z.looseObject({ notAppliedFrom: z.number().int().optional() });
  function notAppliedFromOf(outcome: unknown): number | undefined {
    if (!isMap(outcome)) return undefined;
    const parsed = NotApplied.safeParse(outcome);
    if (parsed.success && parsed.data.notAppliedFrom !== undefined) return parsed.data.notAppliedFrom;
    if (typeof outcome.why !== "string") return undefined;
    const stopped = /^request (\d+) was not sent: /.exec(outcome.why);
    if (stopped) return Number(stopped[1]);
    const refused = /^the vendor refused request (\d+) after earlier ones took effect: /.exec(outcome.why);
    if (refused) return Number(refused[1]);
    const answered = /^the vendor answered (\d+) to request (\d+): /.exec(outcome.why);
    return answered && definiteRefusal(Number(answered[1])) ? Number(answered[2]) : undefined;
  }
  // A resumed suffix refreshed the write's send facts: whatever it sent may have taken effect, so only the requests the
  // new answer still marks not applied (if any) may be resumed again.
  async function spendResume(r: Row, outcome: { why: string; sent: number[]; notAppliedFrom?: number }): Promise<void> {
    const prior = isMap(r.outcome) ? Object.fromEntries(Object.entries(r.outcome).filter(([k]) => k !== "notAppliedFrom")) : {};
    await d.store.pool.query(
      "update core.writes set outcome = $3, updated_at = now() where workspace_id = $1 and id = $2 and state = 'unknown'",
      [d.ws, r.id, JSON.stringify({ ...prior, why: outcome.why, sent: outcome.sent, ...(outcome.notAppliedFrom !== undefined ? { notAppliedFrom: outcome.notAppliedFrom } : {}) })],
    );
  }
  async function statusOfRow(r: Row, m: LoadedModule): Promise<z.infer<typeof StatusAnswer> | undefined> {
    const out = await d.workers.invoke(m.name, "hook:status", { connection: r.connection, tool: r.tool, args: r.args, rendered: r.rendered }, timeoutOf(r.connection), {
      bound: { connection: r.connection, account: r.account ?? "default" },
    });
    if (!("ok" in out) && out.error === "no_handler") return { state: "unsupported" };
    const a = "ok" in out ? StatusAnswer.safeParse(out.value) : undefined;
    return a?.success ? a.data : undefined;
  }
  type Finished = { state: "failed" | "unknown" | "unsupported" } | { state: "delivered"; result: unknown };
  async function finishProof(r: Row, m: LoadedModule, a: Exclude<z.infer<typeof StatusAnswer>, { state: "resume" }>): Promise<Finished> {
    if (a.state !== "delivered") return { state: a.state };
    const result = capBytes(a.result ?? null, r);
    // A proven write is told to its module like a confirmed one, whichever path proved it.
    await delivered(r, m, result);
    return { state: "delivered", result };
  }
  type Proven = Finished | { state: "spent"; outcome: Exclude<Outcome, { outcome: "failed" }> };
  async function proven(effectKey: string, m: LoadedModule, resume?: ResumeCheck, fresh?: Outcome): Promise<Proven> {
    const { rows } = await d.store.pool.query("select id from core.writes where workspace_id = $1 and effect_key = $2", [d.ws, effectKey]);
    const r = rows[0] ? await load(String(rows[0].id)) : undefined;
    if (!r || writeDigest(r) !== r.digest) return { state: "unknown" };
    const first = await statusOfRow(r, m);
    if (!first) return { state: "unknown" };
    if (first.state !== "resume") return finishProof(r, m, first);
    const o = owner(r.connection);
    const rendered = Rendered.safeParse(r.rendered);
    if (!o || o.m.name !== m.name || o.c.transport.kind !== "http" || !rendered.success || rendered.data.requests.some((q) => "webpush" in q)) return { state: "unknown" };
    const requests = rendered.data.requests.flatMap((q) => ("webpush" in q ? [] : [q]));
    if (first.from < 1 || first.from >= requests.length || requests.slice(first.from).some((q) => hasRef(q.path) || hasRef(q.body))) return { state: "unknown" };
    // A plan's read-backs are judged together, and the executor keeps no verdict for one already sent: a suffix may resume
    // only before the first read-back has run, so the counters always cover every read-back of the write.
    if (requests.slice(0, first.from).some((q) => q.expect !== undefined)) return { state: "unknown" };
    // Only a suffix known to have had no effect may be sent: a lost answer or an abandoned claim may still be in flight.
    const notAppliedFrom = fresh ? (fresh.outcome === "unknown" ? fresh.notAppliedFrom : undefined) : notAppliedFromOf(r.outcome);
    if (notAppliedFrom === undefined || first.from < notAppliedFrom) return { state: "unknown" };
    if (unsound(r)) return { state: "unknown" };
    const gone = await accountGone(r).catch(() => "the account check failed");
    if (gone) return { state: "unknown" };
    if (o.c.sends[r.tool]?.recheck) {
      const no = await recheck(r, m).catch(() => "the last check before sending could not run");
      if (no) return { state: "unknown" };
    }
    if (!resume) return { state: "unknown" };
    const no = await d.store.tx(resume).catch(() => "the resume check failed");
    if (no) return { state: "unknown" };
    const observed: Parameters<typeof answered>[1][] = [];
    // A throw after the request may have left keeps whatever the send already recorded; one before it leaves nothing sent.
    const resumeSend = async (): Promise<Outcome> => {
      let sent: Outcome | undefined;
      try {
        sent = await http(r, o.r, observed, first.from);
        for (const a of observed) await answered(r, a);
        return sent;
      } catch (err) {
        if (sent) log("error", "executor", `recording the answer to the resumed request failed`, err);
        return sent ?? { outcome: "unknown", why: `the resumed request failed: ${errText(err)}` };
      }
    };
    const out = await resumeSend();
    const priorOutcome: unknown = fresh ?? r.outcome;
    const priorSent = isMap(priorOutcome) && Array.isArray(priorOutcome.sent) ? priorOutcome.sent.filter((n): n is number => typeof n === "number") : [];
    const outSent = out.outcome === "unknown" ? (out.sent ?? []) : [];
    const sent = [...new Set([...priorSent, ...outSent])].sort((a, b) => a - b);
    const record = async (next: { why: string; notAppliedFrom?: number }): Promise<Proven> => {
      if (fresh) return { state: "spent", outcome: { outcome: "unknown", why: next.why, sent, ...(next.notAppliedFrom !== undefined ? { notAppliedFrom: next.notAppliedFrom } : {}) } };
      await spendResume(r, { why: next.why, sent, ...(next.notAppliedFrom !== undefined ? { notAppliedFrom: next.notAppliedFrom } : {}) });
      return { state: "unknown" };
    };
    if (out.outcome === "delivered") {
      const after = await statusOfRow(r, m);
      if (after?.state === "delivered") return finishProof(r, m, after);
      return record({ why: "the resumed request was answered, and proof has not seen its effect yet" });
    }
    if (out.outcome === "failed") return { state: "unknown" };
    // A definitively refused request had no effect; a lost answer may still be landing. Either way, only the new mark
    // (absent when ambiguous) may be resumed from now on.
    return record({ why: out.why, ...(out.notAppliedFrom !== undefined ? { notAppliedFrom: out.notAppliedFrom } : {}) });
  }

  return {
    async execute(w, resume) {
      const r = await load(w.writeId);
      if (!r) return failed("no such write in this workspace");
      if (r.connection !== w.connection || r.tool !== w.tool) return failed("the write names another tool than its record");
      const o = owner(r.connection);
      if (!o) return failed(`no loaded module serves ${r.connection}`);
      // A setup action runs only as the owner's own press (an owner write), whoever else filed it.
      if (ownerOnly(o.m, r.connection, r.tool) && r.origin?.kind !== "owner") return failed(`${r.connection}.${r.tool} is the owner's own setup action`);
      let bad: string | undefined;
      try {
        bad = unsound(r) ?? (await accountGone(r));
      } catch (err) {
        if (err instanceof SignInUnavailable) return failed(err.message);
        throw err;
      }
      if (bad) return failed(bad);
      const call = { ws: w.ws, writeId: w.writeId, connection: r.connection, tool: r.tool, ...(r.account ? { account: r.account } : {}), args: r.args, ...(r.rendered !== null ? { rendered: r.rendered } : {}), effectKey: r.effect_key };
      switch (o.c.transport.kind) {
        case "mcp":
        {
          const out = classifyMcp(o.c, await d.mcp.request(r.connection, r.account ?? "default", "tools/call", { name: r.tool, arguments: r.args }, { write: true }));
          return out.outcome === "delivered" ? { outcome: "delivered", result: capBytes(out.result, r) } : out;
        }
        case "worker":
          return worker(r, o.m, o.c);
        case "adapter":
          return d.adapter ? d.adapter.execute(call) : failed(`${r.connection} is an adapter connection, and no adapter client is wired in this build`);
        case "http": {
          const m = o.m.bundle ? o.m : undefined;
          const group = o.c.sends[r.tool]?.serial;
          const send = async () => {
            if (m && o.c.sends[r.tool]?.recheck) {
              const bad = await recheck(r, m);
              if (bad) return { bad };
            }
            const observed: Parameters<typeof answered>[1][] = [];
            return { out: await http(r, o.r, observed), observed };
          };
          const sent = group ? await inSerial(`${r.connection}:${group}`, send) : await send();
          if ("bad" in sent) return failed(sent.bad ?? "");
          const observed = sent.observed;
          let out = sent.out;
          for (const a of observed) await answered(r, a);
          if (out.outcome === "unknown" && m) {
            // A lost answer the module can prove delivered (its own mark at the vendor) is delivered now. Anything else
            // stays unknown: a request just sent may still be landing, so "not there yet" proves nothing.
            const proof = await proven(r.effect_key, m, resume, out).catch((): Proven => ({ state: "unknown" }));
            if (proof.state === "delivered") return { outcome: "delivered", result: proof.result };
            if (proof.state === "spent") return proof.outcome;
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
    async status(w, resume) {
      // Another workspace's write is not this executor's to prove.
      if (w.ws !== d.ws) return "unknown";
      // A receipt proves a module's own write whatever has become of the module since.
      const done = await receipt(w.effectKey);
      if (done) {
        const refused = refusedAnswer(owner(w.connection)?.c, done.result);
        return refused === undefined ? { state: "delivered" as const, result: capBytes(done.result, { connection: w.connection, tool: "result" }) } : { state: "failed" as const, error: refused };
      }
      const o = owner(w.connection);
      if (o?.c.transport.kind === "adapter" && d.adapter?.status) return d.adapter.status(w);
      if ((o?.c.transport.kind === "http" || o?.c.transport.kind === "worker") && o.m.bundle) {
        const proof = await proven(w.effectKey, o.m, resume);
        return proof.state === "delivered" ? proof : proof.state === "spent" ? "unknown" : proof.state;
      }
      // A vendor MCP server cannot prove what it received, and no other transport can say more than the code above did.
      return "unsupported";
    },
  };
}
