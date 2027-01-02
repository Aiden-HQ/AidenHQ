import { createHash } from "node:crypto";
import { canonicalJson, signedPaths, toolsOf, type Connection, type Outside } from "@aidenhq/core-sdk";
import { argsRefusal, evidenced, outsideOf, releaseResult } from "../policy/index.ts";
import { z } from "zod";
import { type AttemptRef, errText, ToolOutside, GOAL_ARG, inputValidator, isMap, OWNER_REPOS_SETTING, ownerListed, type Refusal, refuse, TOOL_RESULT_MAX, toolUnavailable, unreadToolDrift, wantsGoalArg, type WorkspaceId, log } from "../kinds/index.ts";
import { keyedSerial } from "../proc/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { ToolPorts, ToolResult } from "../writes/index.ts";
import { appAccount, appNeed, lacks, planNeed, type AppMints } from "./app-account.ts";
import type { CredentialStore } from "./credentials.ts";
import type { Credentials } from "./outbound.ts";
import type { Mcp } from "./mcp.ts";
import type { NetPolicy } from "./netpolicy.ts";
import { appToken, credentialFor, fairTimeout, healthOf, refusedAgain, renewOn401 } from "./outbound.ts";
import { RAW_TOOLS, rawGet, rawPlan } from "./raw-http.ts";
import { CONNECTIONS_PAGE, TOOL_MS, type ResolvedConnection } from "./connection.ts";
import { bindRequest, checkPlan, Plan, Verify, type Rendered } from "./plan-check.ts";
import type { LoadedModule, Registry } from "./registry.ts";
import { ownerOnly } from "./setup.ts";
import { reportStatus, STATUS_COLS, StatusRow } from "./status.ts";
import { Listed, ListPage } from "./tool-list.ts";
import { normaliseToolSchema } from "./tool-schema.ts";
import type { CallBy, InvokeResult, LiveCall, Workers } from "./workers.ts";

// The module host's side of a tool call: `prepare` (refusal, schema, account, the module's `hook:args`), `read` (the
// transport, `hook:result`, the size cap), and the catalog that keeps each tool's description and schema current and
// disables a tool the vendor changed under it.

/** The most an agent is handed from one call (today's kernel value). */
const MAX_RESULT = 1024 * 1024;
export const oversized = (connection: string, tool: string, n: number) =>
  `oversized-result: ${connection}.${tool} answered ${n} bytes, over the ${MAX_RESULT}-byte limit an agent is handed. The call ran; ask for less (a narrower query, a page, a field list), and don't repeat a write.`;
const REFRESH_MS = 10 * 60_000;
// The startup catalog pass waits on each worker's `hook:tools` before the kernel reports prepared. A module's list is
// local code and answers at once; the bound keeps a hook that never does from holding start past the updater's 180 s
// readiness deadline (core/src/updater/run.ts GATE_MS), which would turn one broken module into a rollback.
const START_CATALOG_MS = 30_000;
// The warning line a drift writes, under a key of its own content, so the catalog clears only its own lines and the
// owner dismissing one drift never hides a later, different one.
const DRIFT = "upstream changed: ";
const DRIFT_PREFIX = "drift-";

// `account`: the account the kernel fixed for this call (a source reads the account its invocation is bound to); never taken from a worker.
// `uncapped`: a source's own read, which gets the whole answer (or a machine-readable size failure), never the agent-facing cap notice.
// `ownTimeout`: the read runs on its connection's own timeout, still cancelled when its parent call ends (a source run's
// compute read: the listening call's lease deadline moves on renewal, and a snapshot of it would cut a long read short).
type ToolCall = { connection: string; tool: string; args: unknown; account?: string; uncapped?: true; ownTimeout?: true; effect?: string };
type Prepared = { args: unknown; account?: string };
type ToolHost = {
  ports: ToolPorts;
  // A read module code makes as its caller: prepared and capped like an agent's, within the caller's own call.
  // `parent` absent: a read on its own (a sign-in's probe), bounded by the connection's timeout, or by `own` (a recheck's deadline and end).
  readFor(ref: AttemptRef | undefined, c: ToolCall, parent?: LiveCall, by?: CallBy, own?: { timeoutMs?: number; signal?: AbortSignal; observedAt?: number; probe?: true }): Promise<ToolResult>;
  // Every connection's tool list into the catalog, with the drift rule. `live: false` reads the lists stored last time
  // instead of asking vendors, so a start applies a known drift before it serves anything.
  // `module`: only that module's code connections, whose tools its revision's worker declares (it just went live).
  // `connection`: that one connection's list.
  refresh(o?: { live?: boolean; module?: string; connection?: string }): Promise<void>;
  /** `refresh({ live: true, module })` whose failure rejects, for a publication that must not report ready on an old catalog. */
  refreshStrict(module: string): Promise<void>;
  stop(): Promise<void>;
};
type Deps = { store: Store; ws: WorkspaceId; registry: Registry; workers: Workers; mcp: Mcp; net: NetPolicy; credentials: Credentials; creds: CredentialStore; mints?: AppMints; ownerRepos?: () => string[]; adapterAccount?: (connection: string) => Promise<string | undefined>; adapterRead?: (connection: string, tool: string, args: unknown, timeoutMs?: number) => Promise<{ ok: true; result: unknown } | { ok: false; error: string }>; adapterList?: (connection: string, timeoutMs?: number) => Promise<Listed[] | undefined> };

const sizeOf = (v: unknown) => Buffer.byteLength(typeof v === "string" ? v : JSON.stringify(v ?? null));
/** A result an agent is handed, at most MAX_RESULT bytes: over it, the notice that the call ran. */
/** The module serving a connection, its declaration and the connection as resolved now. */
export const servedBy = (registry: Pick<Registry, "connection">, connection: string): { m: LoadedModule; c: Connection; r: ResolvedConnection } | undefined => {
  const r = registry.connection(connection);
  return r && { m: r.module, c: r.decl, r };
};
export const capBytes = <T>(v: T, c: { connection: string; tool: string }): T | string => (sizeOf(v) > MAX_RESULT ? oversized(c.connection, c.tool, sizeOf(v)) : v);
const RenderRow = z.object({ signs: z.string().nullable(), sends: z.object({ verify: Verify.optional() }).loose().nullable() });
const ToolRow = z.object({ sends: z.object({ refuse: z.string().optional() }).nullable(), input_schema: z.unknown() });
const Declared = z.record(z.string(), z.record(z.string(), z.object({ description: z.string().optional(), input_schema: z.unknown().optional() })));

// What a read that gave no answer says, in the vendor's or the kernel's words.
const said = (r: ToolResult): string | undefined => (r.kind === "failed" ? r.error : r.kind === "refused" ? r.why : undefined);


const invokeFailure = (r: Exclude<InvokeResult, { ok: true }>): ToolResult =>
  r.error === "refused" ? { kind: "refused", code: "refused", why: r.why } : { kind: "failed", error: r.why, ...(r.unauthorized ? { unauthorized: true as const } : {}), ...(r.retryAt === undefined ? {} : { retryAt: r.retryAt }) };

/** The text an MCP tool result carries: its text parts, and anything else as JSON. */
export function mcpText(result: unknown): string {
  const content = isMap(result) && Array.isArray(result.content) ? result.content : [];
  return content.map((c) => (isMap(c) && c.type === "text" && typeof c.text === "string" ? c.text : JSON.stringify(c))).join("\n");
}

// The loop's own check of a tool's arguments; a tool with no schema yet is left to the vendor, which validates anyway.
function argsError(schema: unknown, args: unknown): string | undefined {
  if (!isMap(schema)) return undefined;
  const s = inputValidator(schema);
  if ("unreadable" in s) return s.unreadable;
  const r = s.safeParse(args);
  return r.success ? undefined : r.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ");
}

// The schema of a signed field's path (`body.value`: the `value` property of `body`'s object schema), following a local
// `$ref` on the way. A path through an `anyOf` reads as drift, which holds the tool off visibly.
function schemaAt(schema: unknown, field: string): unknown {
  const deref = (s: unknown): unknown => {
    if (!isMap(s) || typeof s.$ref !== "string" || !s.$ref.startsWith("#/")) return s;
    let at: unknown = schema;
    for (const seg of s.$ref.slice(2).split("/")) at = isMap(at) ? at[seg.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
    return at;
  };
  let at = schema;
  for (const seg of field.split(".")) {
    const each = seg.endsWith("[]");
    const obj = deref(at);
    at = isMap(obj) && isMap(obj.properties) ? obj.properties[each ? seg.slice(0, -2) : seg] : undefined;
    if (each) {
      const list = deref(at);
      at = isMap(list) ? list.items : undefined;
    }
  }
  return at;
}

// Whether a schema takes text: `type: string` (alone or in a list), a string branch of `anyOf`/`oneOf`, or a local
// `$ref` to one.
function takesText(field: unknown, root: unknown, depth = 0): boolean {
  if (!isMap(field) || depth > 8) return false;
  if (field.type === "string" || (Array.isArray(field.type) && field.type.includes("string"))) return true;
  for (const k of ["anyOf", "oneOf"]) {
    const branches = field[k];
    if (Array.isArray(branches) && branches.some((b) => takesText(b, root, depth + 1))) return true;
  }
  if (typeof field.$ref === "string" && field.$ref.startsWith("#/")) {
    let at: unknown = root;
    for (const seg of field.$ref.slice(2).split("/")) at = isMap(at) ? at[seg.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
    return takesText(at, root, depth + 1);
  }
  return false;
}

// Why a declared tool is held off against the upstream list, if it is. `before`: the tool as last listed, so a read
// hint the vendor withdraws counts (MCP reads an absent hint as "may write").
// Every drift about the read-only hint says "only reads", so a withdrawn hint is remembered through the tool going
// missing and coming back.
const READS = "only reads";
// A write the vendor's list leaves out while it lists the connection's reads: most likely a sign-in with read access only,
// not the vendor's removal of the tool. The list says what the sign-in sees, not why, so the connection's problem text words
// the fix as a try (reconnect with write access) and names the other cause.
const HIDDEN = "is not offered to this sign-in";
/** A declared read tool's families: every capability whose primary and alternates name it, or itself alone. */
function familiesOf(c: Connection, tool: string): { primary: string; names: string[] }[] {
  const alternates = c.tools.alternates ?? {};
  const out: { primary: string; names: string[] }[] = [];
  if (Object.hasOwn(alternates, tool)) out.push({ primary: tool, names: [tool, ...(alternates[tool] ?? [])] });
  for (const [primary, names] of Object.entries(alternates)) if (primary !== tool && names.includes(tool)) out.push({ primary, names: [primary, ...names] });
  return out.length ? out : [{ primary: tool, names: [tool] }];
}
function drift(c: Connection, t: { tool: string; access: string; signs: string | null }, up: Listed | undefined, before: Listed | undefined, held: string | null, hidden: boolean): string | undefined {
  const sticky = t.access === "read" && c.read_hint === "trust" && (before?.annotations?.readOnlyHint === true || Boolean(held?.includes(READS)));
  if (!up && hidden && t.access !== "read") return `tool ${t.tool} ${HIDDEN}`;
  if (!up) return sticky ? `tool ${t.tool} is gone upstream, and must say again that it ${READS}` : `tool ${t.tool} is gone upstream`;
  if (t.signs) {
    const lost = signedPaths(t.signs).find((p) => !takesText(schemaAt(up.inputSchema, p), up.inputSchema));
    if (lost !== undefined) return `tool ${t.tool} signs ${lost}, which upstream no longer takes as text`;
  }
  if (t.access === "read" && c.read_hint === "trust") {
    const hint = up.annotations?.readOnlyHint;
    // A withdrawn hint holds until the vendor says read-only again.
    if (hint === false || (hint !== true && sticky)) return `tool ${t.tool} is tagged read but upstream no longer says it ${READS}`;
  }
  return undefined;
}

const SELECTOR = { type: "string", description: "Which connected account to use; the default account when left out.", "x-aidenhq": "account" };
/** The repository one planned request targets by its connection's `app.target`, or undefined (a GraphQL step, another host). */
const targetOf = (c: Parameters<typeof appNeed>[0], q: unknown, mints: AppMints | undefined): string | undefined =>
  isMap(q) && typeof q.method === "string" && typeof q.path === "string" && URL.canParse(q.path) ? appNeed(c, q.method, new URL(q.path), mints)?.target : undefined;
const isSelector = (schema: unknown) => isMap(schema) && isMap(schema.properties) && isMap(schema.properties.account) && schema.properties.account["x-aidenhq"] === "account";

// A deadline and a signal for one call and every stage of it: a module's own call bounds a read it makes, and ending
// that call ends the read at whatever stage it is in.
// `observedAt`: when a check whose probe this read is began, so what the exchange shows is ordered with the check's own report.
type Bounds = { deadline: number; signal: AbortSignal; observedAt?: number; probe?: true };

/** An MCP server's complete tools/list as one account sees it (the default account's unless named), page by page (at most 50);
 *  undefined when it can't be had whole, so a partial list never counts as the vendor's. */
export async function listAll(mcp: Pick<Mcp, "request">, connection: string, account = "default"): Promise<Listed[] | undefined> {
  const tools: Listed[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= 50) return undefined;
    const r = await mcp.request(connection, account, "tools/list", cursor ? { cursor } : {}, { write: false });
    const p = r.kind === "ok" ? ListPage.safeParse(r.result) : undefined;
    if (!p?.success) return undefined;
    tools.push(...p.data.tools);
    cursor = p.data.nextCursor;
    if (!cursor) return tools;
  }
}

export function createToolHost(d: Deps): ToolHost {
  const owner = (connection: string) => servedBy(d.registry, connection);
  const timeoutOf = (connection: string) => d.registry.connection(connection)?.timeoutMs ?? TOOL_MS;
  const left = (b: Bounds | undefined, connection: string) => (b ? Math.min(timeoutOf(connection), b.deadline - Date.now()) : timeoutOf(connection));
  const over = (b: Bounds | undefined) => Boolean(b && (b.signal.aborted || Date.now() >= b.deadline));
  const cancelled = (): Refusal => refuse("cancelled", "the calling module's call ended");

  // A run answering someone other than the owner (a bound policy's) reads a refusal only in the kernel's words: a module's
  // hook, plan or account choice may carry the module's or a vendor's. `plan_unavailable` keeps its retryable code with
  // kernel-owned words; the kernel's own checks of the run's call pass.
  const boundRun = async (ref: AttemptRef | undefined): Promise<boolean> =>
    ref !== undefined && ref.ws === d.ws && Boolean((await d.store.pool.query("select 1 from core.attempts a join core.request_policies p on p.workspace_id = a.workspace_id and p.id = a.policy_id where a.workspace_id = $1 and a.id = $2 and p.kind <> 'background'", [d.ws, ref.attempt])).rowCount);
  const KERNEL_WORDS = new Set(["outside_bounds", "bad_args", "unknown_tool", "not_connected", "owner_only", "other_workspace", "cancelled", "tool_disabled", "plan_unavailable"]);
  const kernelWords = async <T,>(ref: AttemptRef | undefined, c: { connection: string; tool: string }, out: T | Refusal): Promise<T | Refusal> => {
    if (!isMap(out) || out.kind !== "refused" || !(await boundRun(ref))) return out;
    const code = String(out.code);
    if (code === "plan_unavailable") return refuse(code, `${c.connection}.${c.tool} could not be planned right now`, typeof out.retryAt === "number" ? out.retryAt : undefined);
    return KERNEL_WORDS.has(code) ? out : refuse("capability_refused", `${c.connection}.${c.tool} refused the call`);
  };
  // A bound run's capability call: its host-derived `outside` facts, or none (unbound, or no capability).
  const outsideFor = async (ref: AttemptRef | undefined, c: { connection: string; tool: string }): Promise<Outside | undefined> => (ref && ref.ws === d.ws ? (await d.store.tx((tx) => outsideOf(tx, ref, c)))?.outside : undefined);
  // `outside`: given by a caller that already derived it (null: none); else derived here, so the module's argument hook sees it.
  const prepareIn = async (ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }, b?: Bounds, given?: Outside | null): Promise<Prepared | Refusal> => kernelWords(ref, c, await prepareRaw(ref, c, b, given));
  const prepareRaw = async (ref: AttemptRef | undefined, c: ToolCall & { ws: WorkspaceId }, b?: Bounds, given?: Outside | null): Promise<Prepared | Refusal> => {
    if (c.ws !== d.ws) return refuse("other_workspace", "this module host serves another workspace");
    const outside = given === undefined ? await outsideFor(ref, c) : (given ?? undefined);
    const o = owner(c.connection);
    if (!o) return refuse("unavailable", `no loaded module serves ${c.connection}`);
    const { rows } = await d.store.pool.query(
      `select t.sends, t.input_schema, t.drift, t.outside, t.account, n.status from core.tools t join core.connections n on n.workspace_id = t.workspace_id and n.name = t.connection
       where t.workspace_id = $1 and t.connection = $2 and t.tool = $3`,
      [d.ws, c.connection, c.tool],
    );
    if (!rows[0]) return refuse("unknown_tool", `${c.connection}.${c.tool} is not offered`);
    const row = ToolRow.parse(rows[0]);
    if (row.sends?.refuse !== undefined) return refuse("tool_refuses", row.sends.refuse);
    // An agent never presses the owner's setup action; the executor holds the same line for every other origin.
    if (ref && ownerOnly(o.m, c.connection, c.tool)) return refuse("owner_only", `${c.connection}.${c.tool} is the owner's own setup action`);
    if (typeof rows[0].drift === "string") return refuse("tool_disabled", rows[0].drift);
    // A sign-in check's health probe tests a stored needs_connect row; every other read waits for a reconnect.
    if (rows[0].status === "needs_connect" && b?.probe !== true) return refuse("not_connected", `${c.connection} is not connected: connect it on ${CONNECTIONS_PAGE}`);
    let args = c.args;
    let account: string | undefined;
    // A connection that sends a secret map's entries has its account pinned by the module's own hook from who is asking: an
    // `account` argument names nothing there.
    const mapped = o.r.auth.kind === "secret_map";
    const selects = !mapped && (o.c.transport.kind !== "mcp" || isSelector(row.input_schema));
    if (o.c.accounts === "many" && selects && isMap(args) && args.account !== undefined && typeof args.account !== "string") return refuse("bad_args", "account: name the connected account as text");
    if (o.c.accounts === "many" && !mapped && (c.account !== undefined || (selects && isMap(args) && typeof args.account === "string"))) {
      const named = c.account ?? String(isMap(args) ? args.account : "");
      const held = await d.creds.accounts(c.connection).catch(() => []);
      // An address cannot be an account name, so a sole connected account answers to its mailbox address; several still refuse it.
      const sole = held.length === 1 ? held[0] : undefined;
      const target = c.account === undefined && sole !== undefined && named.includes("@") ? sole.account : named;
      account = target;
      // The module's schema names an account by its short Connections name, so the resolved account replaces an
      // address-shaped selector before the module validates the arguments: a mailbox address can be longer than that cap.
      if (target !== named && isMap(args)) args = { ...args, account: target };
      const credentialed = o.c.transport.kind === "mcp" || o.c.transport.kind === "http";
      // A named account must be one the kernel holds a credential for; it is never sent through another. One the kernel
      // bound is looked up by its exact name: the name "default" is never the current default.
      if (credentialed && c.account !== undefined && !held.some((a) => a.account === target)) return refuse("unknown_account", `${c.connection} has no account ${target}`);
      if (credentialed) {
        const h = await credentialFor(d.credentials, { connection: c.connection, account: target });
        if ("outage" in h) return refuse("unavailable", h.outage);
        if ("missing" in h) return refuse("unknown_account", `${c.connection} has no account ${target}`);
      }
    }
    // A tool only a second account lists (its schema is that account's) is called with that account when none is named.
    if (account === undefined && c.account === undefined && o.c.accounts === "many" && !mapped && typeof rows[0].account === "string" && (o.c.transport.kind === "mcp" || o.c.transport.kind === "http")) {
      // The bound account stands only while it is still a secondary one: made the default, it is what an unnamed call uses anyway.
      // A read of the accounts that fails refuses the call, so it never falls back to the default account for a tool it lacks.
      const held = await d.creds.accounts(c.connection).then((a) => ({ a }), (err: unknown) => ({ err: errText(err) }));
      if ("err" in held) return refuse("unavailable", `${c.connection}'s accounts could not be read: ${held.err.slice(0, 200)}`);
      if (held.a.some((a) => a.account === rows[0]?.account && !a.isDefault)) account = rows[0].account;
    }
    // The account the write will use is fixed now, so reconnecting as another account while it waits for review cannot
    // redirect it: with none named, it is the connection's default as of this call.
    if (c.account === undefined && (account === undefined || account === "default") && (o.c.transport.kind === "mcp" || o.c.transport.kind === "http")) {
      const mine = (await d.creds.accounts(c.connection).catch(() => [])).find((a) => a.isDefault);
      if (mine) account = mine.account;
    }
    // An adapter holds one session: a write is tied now to the account it is signed in as, so a relink while it waits for review
    // cannot send it from another, and a bound call goes only as its account. A write that cannot be named sends nothing; a read still runs.
    if (account === undefined && (row.sends !== null || c.account !== undefined) && o.c.transport.kind === "adapter" && d.adapterAccount) {
      // A probe that fails is the adapter being down, not a sign-out: a source's read retries it rather than waiting on the owner.
      const probed = await d.adapterAccount(c.connection).then((a) => ({ a }), (err: unknown) => ({ down: errText(err) }));
      if ("down" in probed) return refuse("unavailable", `${c.connection}'s adapter is down: ${probed.down.slice(0, 300)}`);
      account = probed.a;
      if (account === undefined) {
        if (row.sends !== null) return refuse("not_connected", `${c.connection} is signed out: a write could not be tied to the account it is approved for`);
        account = c.account;
      }
      // A call the kernel bound to an account (the one a summons came in on) goes only as that account.
      if (c.account !== undefined && c.account !== account) return refuse("account_changed", `${c.connection} is signed in as another account than the one this conversation came in on`);
    }
    // A vendor MCP server knows nothing of the kernel's accounts: the selector the catalog added is taken off.
    if (o.c.accounts === "many" && o.c.transport.kind === "mcp" && isMap(args) && isSelector(row.input_schema)) args = Object.fromEntries(Object.entries(args).filter(([k]) => k !== "account"));
    // A vendor tool that wants the user's goal (Glean's `_user_goal`) gets the call's own first text argument (its query, already on its
    // way to that vendor): no model is asked for it, and nothing else of the task leaves.
    if (o.c.transport.kind === "mcp" && wantsGoalArg(row.input_schema) && isMap(args) && !(typeof args[GOAL_ARG] === "string" && args[GOAL_ARG].trim())) {
      const asked = Object.entries(args).find(([k, v]) => k !== GOAL_ARG && typeof v === "string" && v.trim());
      args = { ...args, [GOAL_ARG]: typeof asked?.[1] === "string" ? asked[1].trim().slice(0, 300) : "A request from the owner's AidenHQ" };
    }
    const bad = argsError(row.input_schema, args);
    if (bad) return refuse("bad_args", bad);
    if (o.m.bundle) {
      if (over(b)) return cancelled();
      const r = await d.workers.invoke(o.m.name, "hook:args", { connection: c.connection, tool: c.tool, args, ...(account ? { account } : {}) }, left(b, c.connection), {
        ...(ref ? { ref } : {}),
        ...(c.effect ? { execute: { effectKey: c.effect } } : {}),
        bound: { connection: c.connection, account: account ?? "default" },
        ...(outside ? { outside } : {}),
        ...(b ? { signal: b.signal } : {}),
      });
      if ("ok" in r) {
        // The hook pins or refuses; an answer with neither keeps the arguments as they are.
        if (isMap(r.value) && typeof r.value.refuse === "string") return refuse("hook_refused", r.value.refuse);
        if (isMap(r.value) && "args" in r.value) args = r.value.args;
        // It may also pin the account the write goes as, on a connection with several (an agent's own Slack app: the account is
        // the agent's entry in the secret map, never one a caller names). It must be one the kernel holds a credential for.
        if (isMap(r.value) && typeof r.value.account === "string" && o.c.accounts === "many") {
          account = r.value.account;
          const h = await credentialFor(d.credentials, { connection: c.connection, account });
          if ("outage" in h) return refuse("unavailable", h.outage);
          if ("missing" in h) return refuse("unknown_account", `${c.connection} has no account ${account}`);
        }
      } else if (r.error !== "no_handler") return refuse(r.error === "refused" ? "hook_failed" : "plan_unavailable", `${c.connection}'s hook:args: ${r.why}`, r.retryAt);
    }
    // Its account is the hook's to name: with none, nothing is sent (an entry that happens to be called `default` is not the default).
    if (mapped && account === undefined) return refuse("no_account", `${c.connection}'s account is named by its module from who is asking, and it named none`);
    // A capability call goes out only with arguments its capability accepts, as the module's hook left them.
    if (outside) {
      const declared = ToolOutside.safeParse(rows[0].outside);
      const bad = declared.success ? argsRefusal(declared.data, args) : "it declares no capability";
      if (bad) return refuse("outside_bounds", `${c.connection}.${c.tool}: ${bad}`);
    }
    return { args, ...(account ? { account } : {}) };
  };

  // A `sweep` read with no account named runs once per connected account, each invocation bound to that account's
  // credential by the kernel, under one shared deadline; every account answers in the merged result, a failure as its
  // labelled error. A tool refused for every account (not offered, not connected) is that refusal.
  const readIn = async (ref: AttemptRef | undefined, c: ToolCall, b?: Bounds, by?: CallBy): Promise<ToolResult> => {
    const o = owner(c.connection);
    const named = c.account !== undefined || (isMap(c.args) && c.args.account !== undefined);
    if (!o || named || o.c.accounts !== "many" || !o.c.tools.sweep?.includes(c.tool)) return readOne(ref, c, b, by);
    // A vendor tool whose own `account` is not the kernel's selector could not be pointed at each account.
    if (o.c.transport.kind === "mcp") {
      const { rows } = await d.store.pool.query("select input_schema from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [d.ws, c.connection, c.tool]);
      if (!isSelector(rows[0]?.input_schema)) return readOne(ref, c, b, by);
    }
    // A capability's answer is released whole and in its declared shape, so a bound run never sweeps (the merge names accounts).
    if (await outsideFor(ref, c)) return readOne(ref, c, b, by);
    const accounts = await d.creds.accounts(c.connection).catch(() => []);
    if (accounts.length < 2) return readOne(ref, c, b, by);
    const end = new AbortController();
    const shared: Bounds = b ?? { deadline: Date.now() + timeoutOf(c.connection), signal: end.signal };
    const args = isMap(c.args) ? c.args : {};
    const each = await Promise.all(accounts.map(async ({ account }) => ({ account, r: await readOne(ref, { ...c, args: { ...args, account } }, shared, by) })));
    const first = each[0]?.r;
    if (first?.kind === "refused" && each.every((e) => e.r.kind === "refused" && e.r.code === first.code)) return first;
    // No account answering is a failure, so a check reading the sweep never takes all-failed as healthy.
    if (each.every((e) => e.r.kind !== "ok")) {
      const unauthorized = each.every((e) => e.r.kind === "failed" && e.r.unauthorized === true);
      return { kind: "failed", error: each.map(({ account, r }) => `${account}: ${said(r) ?? "unknown"}`).join("; "), ...(unauthorized ? { unauthorized: true as const } : {}) };
    }
    const rows = each.map(({ account, r }) => (r.kind === "ok" ? { account, result: r.result } : { account, error: said(r) ?? "the answer is unknown" }));
    // Every account keeps its label and a way to continue: past the model's share, an account's answer is replaced by how
    // to read it alone, never cut off with the accounts after it.
    const share = Math.floor(TOOL_RESULT_MAX / rows.length) - 200;
    // Measured as the model reads it: serialized, escapes included.
    const len = (v: unknown) => JSON.stringify(v ?? null).length;
    const fit = (x: (typeof rows)[number]) => {
      // An escape is at most 6 characters, so an eighth of the share always fits once serialized.
      if (!("result" in x)) return len(x) > share ? { account: x.account, error: `${x.error.slice(0, Math.max(0, Math.floor(share / 8)))} [cut]` } : x;
      return len(x) > share ? { account: x.account, more: `this account's answer is ${len(x.result)} characters, more than fits beside the others: call again with account "${x.account}" to read it` } : x;
    };
    const fitted = len({ accounts: rows }) <= TOOL_RESULT_MAX ? rows : rows.map(fit);
    return { kind: "ok", result: capBytes({ accounts: fitted }, c) };
  };

  // An owner-added API's `get` with the connection's credential, its answer told as the connection's health: a 401 renews the
  // credential and reads once more with the replacement, and no answer within the connection's own time is the API being down.
  const rawRead = async (connection: string, c: Connection, args: unknown, cred: { headers: Record<string, string>; account?: string; value?: string }, b: Bounds | undefined): Promise<ToolResult> => {
    const startedAt = Date.now();
    const budget = left(b, connection);
    // `status`: the API's answer, null when it gave none, undefined when nothing was sent (bad arguments).
    const get = async (headers: Record<string, string>): Promise<{ r: ToolResult; status: number | null | undefined }> => {
      const seen: { status?: number | null } = {};
      const r = await rawGet(c, args, { net: d.net, headers, timeoutMs: budget, ...(b ? { signal: b.signal } : {}), answered: (s) => (seen.status = s ?? null) });
      return { r, status: seen.status };
    };
    let { r, status } = await get(cred.headers);
    if (status === 401 && cred.account !== undefined && cred.value !== undefined) {
      const renewal = await renewOn401(d.credentials, connection, { headers: cred.headers, account: cred.account, value: cred.value }, startedAt);
      if (!("sent" in renewal)) return "refused" in renewal && r.kind === "failed" ? { ...r, unauthorized: true } : r;
      ({ r, status } = await get(renewal.sent.headers));
      if (status === 401 && (await refusedAgain(d.credentials, connection, renewal, startedAt))) return r.kind === "failed" ? { ...r, unauthorized: true } : r;
    }
    if (status === undefined) return r;
    const cut = Date.now() >= startedAt + budget && !fairTimeout(budget, timeoutOf(connection));
    const health = status === null ? (b?.signal.aborted || cut ? undefined : "unavailable") : healthOf(status);
    if (health && health !== "rejected") await d.credentials.observe?.(connection, health, startedAt, status === null ? "the API did not answer" : `the API answered ${status}`, ...(cred.account === undefined ? [] : [cred.account]));
    return r;
  };

  // A read under a bound policy carries its `outside` facts to the worker, and its result reaches the run only through
  // `releaseResult`.
  const readOne = async (ref: AttemptRef | undefined, c: ToolCall, b?: Bounds, by?: CallBy): Promise<ToolResult> => {
    const facts = ref && ref.ws === d.ws ? await d.store.tx((tx) => outsideOf(tx, ref, c)) : null;
    const out = await readRaw(ref, c, b, by, facts?.outside);
    if (!facts || !ref) return out;
    // A refusal may carry the module's or the vendor's words: the run reads only the kernel's.
    if (out.kind === "refused") return out.code === "outside_bounds" || out.code === "capability_refused" ? out : refuse("capability_refused", `${facts.outside.capability.name} refused the call`);
    if (out.kind !== "ok" && out.kind !== "failed") return out;
    const effect = c.effect ?? `read:${ref.attempt}:${c.connection}.${c.tool}:${createHash("sha256").update(canonicalJson(c.args ?? null)).digest("hex")}`;
    const r = await d.store.tx((tx) => releaseResult(tx, d.ws, { policy: facts.policy, attempt: ref.attempt, capability: facts.outside.capability, effect }, out.kind === "ok" ? { ok: true, result: out.result } : { ok: false }));
    return r.ok ? { kind: "ok", result: evidenced(r), ...(out.kind === "ok" && out.account !== undefined ? { account: out.account } : {}) } : refuse(r.code, r.why);
  };
  // The transport call, then the module's `hook:result`, then the cap.
  const readRaw = async (ref: AttemptRef | undefined, c: ToolCall, b: Bounds | undefined, by: CallBy | undefined, outside: Outside | undefined): Promise<ToolResult> => {
    if (ref && ref.ws !== d.ws) return refuse("other_workspace", "this module host serves another workspace");
    const p = await prepareIn(ref, { ...c, ws: d.ws }, b, outside ?? null);
    if ("kind" in p) return p;
    const o = owner(c.connection);
    if (!o) return refuse("unavailable", `no loaded module serves ${c.connection}`);
    if (over(b)) return cancelled();
    const bound = { connection: c.connection, account: p.account ?? "default" };
    // An attempt's read says which account it went as, so the run's journal binds a read-back to it.
    const readAs = ref ? { account: bound.account } : {};
    const signal = b ? { signal: b.signal } : {};
    // A read the module answers itself, before the vendor is asked: its answer is the result (no `hook:result` after it).
    if (o.m.bundle && o.c.tools.answer?.includes(c.tool)) {
      const r = await d.workers.invoke(o.m.name, "hook:answer", { connection: c.connection, tool: c.tool, args: p.args, account: bound.account }, left(b, c.connection), { ...(ref ? { ref } : {}), bound, ...(outside ? { outside } : {}), ...signal });
      if ("ok" in r && isMap(r.value) && typeof r.value.refuse === "string") return refuse("hook_refused", capBytes(r.value.refuse, c));
      if ("ok" in r && isMap(r.value) && "result" in r.value) return { kind: "ok", result: c.uncapped ? r.value.result : capBytes(r.value.result, c), ...readAs };
      if (!("ok" in r) && r.error !== "no_handler") return { kind: "failed", error: capBytes(`${c.connection}'s hook:answer: ${r.why}`, c) };
    }
    let out: ToolResult;
    switch (o.c.transport.kind) {
      case "http":
        if (o.r.raw) {
          // An owner-added API: the built-in `get`, with the connection's credential.
          if (c.tool !== "get") return refuse("unknown_tool", `${c.connection}.${c.tool} is not a read`);
          const cred = o.r.auth.kind === "none" ? { headers: {} } : await credentialFor(d.credentials, bound);
          if ("outage" in cred) return refuse("unavailable", cred.outage);
          if ("missing" in cred) return { kind: "failed", error: `${c.connection} has no credential for ${bound.account}: connect it on ${CONNECTIONS_PAGE}`, unauthorized: true };
          out = await rawRead(c.connection, o.c, p.args, cred, b);
          break;
        }
      // falls through: a module's http connection reads through its worker
      case "worker": {
        const r = await d.workers.invoke(o.m.name, `tool:${c.connection}.${c.tool}`, p.args, left(b, c.connection), { ...(ref ? { ref } : {}), ...(by ? { by } : {}), bound, ...(outside ? { outside } : {}), ...signal, read: true });
        out = "ok" in r ? { kind: "ok", result: r.value } : invokeFailure(r);
        break;
      }
      case "mcp": {
        const r = await d.mcp.request(c.connection, bound.account, "tools/call", { name: c.tool, arguments: p.args }, { write: false, timeoutMs: left(b, c.connection), ...signal, ...(b?.observedAt === undefined ? {} : { observedAt: b.observedAt }) });
        // The client has already redacted the vendor's answer of the credential it sent.
        if (r.kind === "ok") out = isMap(r.result) && r.result.isError === true ? { kind: "failed", error: mcpText(r.result), answered: true } : { kind: "ok", result: isMap(r.result) && r.result.structuredContent !== undefined ? r.result.structuredContent : mcpText(r.result) };
        else if (r.kind === "too_big") return c.uncapped ? { kind: "failed", error: `oversized: ${c.connection}.${c.tool} answered ${r.bytes} bytes, too many for one read` } : { kind: "ok", result: oversized(c.connection, c.tool, r.bytes) };
        else if (r.kind === "rpc_error") out = { kind: "failed", error: `${c.connection} refused the call (${r.code}): ${r.message}` };
        else if (r.kind === "http") out = r.status === 401 ? { kind: "failed", error: `${c.connection} answered 401: ${r.body.slice(0, 500)}`, unauthorized: true } : { kind: "failed", error: `${c.connection} answered ${r.status}: ${r.body.slice(0, 2000)}`, ...(r.status === 429 ? { answered: true } : {}) };
        else if (r.kind === "session_ended") out = { kind: "failed", error: `${c.connection} ended the session` };
        else out = r.kind === "not_sent" && r.unauthorized ? { kind: "failed", error: `${c.connection}: ${r.why}`, unauthorized: true } : { kind: "failed", error: `${c.connection}: ${r.why}` };
        break;
      }
      case "adapter": {
        if (!d.adapterRead) return refuse("not_wired", `${c.connection} is an adapter connection: its reads go through the adapter client`);
        const r = await d.adapterRead(c.connection, c.tool, p.args, left(b, c.connection));
        if (!r.ok) out = { kind: "failed", error: `${c.connection}: ${r.error}` };
        else out = isMap(r.result) && r.result.isError === true ? { kind: "failed", error: mcpText(r.result), answered: true } : { kind: "ok", result: isMap(r.result) && r.result.structuredContent !== undefined ? r.result.structuredContent : mcpText(r.result) };
        break;
      }
      default: {
        const never: never = o.c.transport;
        return never;
      }
    }
    if (out.kind === "failed") return { ...out, error: capBytes(out.error, c) };
    if (out.kind !== "ok") return out;
    let result = out.result;
    if (o.m.bundle) {
      if (over(b)) return cancelled();
      const r = await d.workers.invoke(o.m.name, "hook:result", { connection: c.connection, tool: c.tool, args: p.args, result }, left(b, c.connection), { ...(ref ? { ref } : {}), bound, ...(outside ? { outside } : {}), ...signal });
      if ("ok" in r && isMap(r.value) && "result" in r.value) result = r.value.result;
      else if (!("ok" in r) && r.error !== "no_handler") return { kind: "failed", error: `${c.connection}'s hook:result: ${r.why}` };
    }
    // The account the read actually went as, so a run's read-back is bound to it (never the address or default it named).
    return { kind: "ok", result: c.uncapped ? result : capBytes(result, c), ...readAs };
  };

  // An http connection's write, after phase 1 has signed it: the worker's `plan:` turns the signed logical args into
  // requests, and the kernel checks them against the signed args and the tool's declared `verify` before they are
  // stored, so what is reviewed, hashed and sent is what was signed. Other transports send the signed args themselves.
  const render = async (ref: AttemptRef | undefined, c: ToolCall & { account?: string }) => kernelWords(ref, c, await renderRaw(ref, c));
  const renderRaw = async (ref: AttemptRef | undefined, c: ToolCall & { account?: string }): Promise<{ rendered: Rendered | undefined; account?: string; unsigned?: true } | Refusal> => {
    const o = owner(c.connection);
    if (!o || o.c.transport.kind !== "http") return { rendered: undefined };
    const { rows } = await d.store.pool.query("select signs, sends from core.tools where workspace_id = $1 and connection = $2 and tool = $3", [d.ws, c.connection, c.tool]);
    const tool = RenderRow.safeParse(rows[0]);
    if (!tool.success) return refuse("unknown_tool", `${c.connection}.${c.tool} is not offered`);
    let planned: unknown;
    if (o.r.raw) {
      // An owner-added API: the built-in `request` renders the agent's own args.
      const raw = rawPlan(o.c, c.tool, c.args, d.net.allowHttp);
      if (typeof raw === "string") return refuse("plan_failed", raw);
      planned = raw;
    } else {
      const outside = await outsideFor(ref, c);
      const r = await d.workers.invoke(o.m.name, `plan:${c.connection}.${c.tool}`, c.args, timeoutOf(c.connection), { ...(ref ? { ref } : {}), bound: { connection: c.connection, account: c.account ?? "default" }, ...(outside ? { outside } : {}) });
      if (!("ok" in r)) {
        const code = r.error === "no_handler" ? "no_plan" : r.error === "refused" ? "plan_failed" : "plan_unavailable";
        return refuse(code, `${c.connection}.${c.tool} has no plan that renders its request: ${r.why}`, r.retryAt);
      }
      planned = r.value;
    }
    const plan = Plan.safeParse(planned);
    if (!plan.success) return refuse("plan_invalid", `${c.connection}.${c.tool}'s plan is not a request list or a webpush: ${plan.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 500)}`);
    const { signs, sends } = tool.data;
    const bad = await checkPlan(o.c, { tool: { ...(signs ? { signs } : {}), ...(sends?.verify ? { verify: sends.verify } : {}) }, plan: plan.data, args: c.args, allowHttp: d.net.allowHttp });
    if (bad) return refuse("render_mismatch", `${c.connection}.${c.tool} rendered something other than what was signed: ${bad}`);
    if ("requests" in plan.data) {
      const requests = plan.data.requests.map((q) => bindRequest(o.c, q));
      const report = plan.data.report ? { report: plan.data.report } : {};
      // Who sends it is decided now and hashed with it: the App where it covers the target with every permission the
      // plan needs, else the account prepare fixed. A broken App refuses the write; it is never sent as the owner instead.
      // A permission GitHub refused for this App recently falls back to the owner on a connection with a sign-in; an
      // App-only connection has none, so it refuses.
      const need = o.c.app ? planNeed(o.c, requests, d.mints) : undefined;
      const mint = need ? d.mints?.[need.identity] : undefined;
      // An App-only connection has no sign-in to file as: a write its App can't send is refused.
      const only = o.c.app?.only === true;
      // A repository the owner listed to take agent work as his own: filed as his sign-in and sent unsigned (the write record
      // still names the agent that made it), never as the App. Any request on it counts (an issue with its project's GraphQL steps).
      const listed = only || !o.c.app ? undefined : requests.map((q) => targetOf(o.c, q, d.mints)).find((t) => t !== undefined && ownerListed(d.ownerRepos?.() ?? [], t));
      if (listed) {
        if (c.account === undefined) return refuse("owner_signin_needed", `${listed} is listed in GitHub's "Repos where agent work goes out as you" (${OWNER_REPOS_SETTING}), so this write goes as the owner's own GitHub sign-in, and ${c.connection} is not signed in: the owner connects it, or takes the repo off that list. Nothing was filed`);
        return { rendered: { requests, ...report }, unsigned: true };
      }
      if (only && !need) return refuse("app_required", `${c.connection} is its App's alone, and this write is not a repository request that App can send`);
      if (!need || !mint) return only ? refuse("app_required", `${c.connection}'s ${need?.identity ?? "install"} App is not set up, so nothing was filed`) : { rendered: { requests, ...report } };
      // GitHub already refused this App this permission on this target: the owner sends it instead, or an App-only
      // connection refuses, until the owner has had time to grant it.
      if (mint.lacks?.(need.target, need.permissions, need.operation)) return only ? refuse("app_lacks", lacks(need)) : { rendered: { requests, ...report } };
      const minted = await appToken(d.mints, need, { fresh: true });
      if ("broken" in minted) return refuse("app_broken", `${c.connection}'s App can't be used, so nothing was filed (it is never sent as the owner instead): ${minted.broken}`);
      if (only && "none" in minted) return refuse("app_required", `the ${need.identity} App is not installed on ${need.target}, or has not accepted what this write needs, so nothing was filed`);
      return { rendered: { requests, ...report }, ...("app" in minted ? { account: appAccount(minted.app) } : {}) };
    }
    // The push is encrypted when it is sent; here it only has to name a subscription the kernel holds. `all` is the
    // owner's every device, fixed now so the stored write names exactly the devices it reaches.
    const push = plan.data.webpush;
    const { rows: subs } = push.subscription === "all"
      ? await d.store.pool.query("select id from core.push_subscriptions where workspace_id = $1 order by id", [d.ws])
      : await d.store.pool.query("select id from core.push_subscriptions where workspace_id = $1 and id = $2", [d.ws, push.subscription]);
    const ids = subs.flatMap((s) => (isMap(s) && typeof s.id === "string" ? [s.id] : []));
    if (!ids.length) return refuse("unknown_subscription", push.subscription === "all" ? "no device has push turned on" : `no push subscription ${push.subscription}`);
    return { rendered: { requests: ids.map((id) => ({ webpush: { ...push, subscription: id } })) } };
  };

  // A read module code makes lives within its caller's call: never started after it, ended the moment it ends.
  // With no caller (a sign-in's probe), the read runs on its own with the connection's timeout.
  const readFor = async (ref: AttemptRef | undefined, c: ToolCall, parent?: LiveCall, by?: CallBy, own?: { timeoutMs?: number; signal?: AbortSignal; observedAt?: number; probe?: true }): Promise<ToolResult> => {
    if (!parent) return readIn(ref, c, own ? { deadline: Date.now() + (own.timeoutMs ?? timeoutOf(c.connection)), signal: own.signal ?? new AbortController().signal, ...(own.observedAt === undefined ? {} : { observedAt: own.observedAt }), ...(own.probe === true ? { probe: true as const } : {}) } : undefined, by);
    if (parent.ended || Date.now() >= parent.deadline) return cancelled();
    const stop = new AbortController();
    const hook = () => stop.abort();
    parent.cleanup.push(hook);
    try {
      return await readIn(ref, c, { deadline: c.ownTimeout ? Date.now() + timeoutOf(c.connection) : parent.deadline, signal: stop.signal }, by);
    } finally {
      const i = parent.cleanup.indexOf(hook);
      if (i >= 0) parent.cleanup.splice(i, 1);
    }
  };

  // One connection's tool list: the vendor's complete tools/list for MCP, the adapter's complete tools/list, or the
  // worker's `hook:tools` for code connections. Undefined when it can't be had whole, so a partial list never counts.
  // `by`: for a connection with several accounts, each tool only a secondary account lists, to that account (filled here).
  async function listOf(name: string, { module: m, decl: c, raw }: ResolvedConnection, timeoutMs?: number, by?: Map<string, string>): Promise<Listed[] | "no_list" | undefined> {
    if (c.transport.kind === "mcp") {
      const tools = await listAll(d.mcp, name);
      if (!tools) return undefined;
      // The default account's list is the base. A tool it lacks (a write only a second sign-in was granted) is offered from the first
      // other live account that lists it, in that account's schema; one both list stays the default's. An account whose sign-in lapsed is
      // not asked, and one whose list fails leaves no list at all, so the previous complete one stands.
      if (c.accounts === "many") {
        const listing = (await d.store.pool.query("select accounts from core.connection_account_list where workspace_id = $1 and name = $2", [d.ws, name])).rows[0]?.accounts;
        const lapsed = new Set(z.array(z.object({ id: z.string(), state: z.string() })).catch([]).parse(listing).filter((a) => a.state === "expired").map((a) => a.id));
        for (const a of (await d.creds.accounts(name).catch(() => [])).filter((x) => !x.isDefault && !lapsed.has(x.account))) {
          const more = await listAll(d.mcp, name, a.account);
          if (!more) return undefined;
          // A vendor's own `account` argument cannot be pointed at the account that lists the tool: the kernel could not select it.
          for (const t of more) if (!tools.some((x) => x.name === t.name) && !(isMap(t.inputSchema) && isMap(t.inputSchema.properties) && Object.hasOwn(t.inputSchema.properties, "account"))) {
            tools.push(t);
            by?.set(t.name, a.account);
          }
        }
      }
      const deny = c.deny ? new RegExp(c.deny) : undefined;
      return tools.filter((t) => !deny?.test(t.name));
    }
    if (raw) return RAW_TOOLS;
    if (c.transport.kind === "adapter") return d.adapterList?.(name, timeoutMs);
    if (!m.bundle) return undefined;
    const r = await d.workers.invoke(m.name, "hook:tools", {}, timeoutMs ?? timeoutOf(name), {});
    // The hook is optional: a module with none keeps its stored schemas, and that is not a list that failed to load.
    if ("error" in r && r.error === "no_handler") return "no_list";
    const declared = "ok" in r ? Declared.safeParse(r.value) : undefined;
    if (!declared?.success) return undefined;
    return Object.entries(declared.data[name] ?? {}).map(([tool, t]) => ({ name: tool, ...(t.description ? { description: t.description } : {}), ...(t.input_schema ? { inputSchema: t.input_schema } : {}) }));
  }

  // A held-off tool is a warning line beside the connection's sign-in state, never its problem: a problem blocks a resume.
  async function showDrift(tx: Tx, name: string): Promise<void> {
    const { rows } = await tx.query("select drift from core.tools where workspace_id = $1 and connection = $2 and drift is not null order by tool", [d.ws, name]);
    const got = await tx.query(`select ${STATUS_COLS}, unbound from core.connections where workspace_id = $1 and name = $2 for update`, [d.ws, name]);
    if (!got.rows[0]) return;
    const was = StatusRow.parse(got.rows[0]);
    if (was.status === "disabled") return;
    const all = [...new Set(rows.map((r) => String(r.drift)))];
    const hidden = all.filter((x) => x.includes(HIDDEN)).map((x) => x.replace(/^tool (\S+) .*$/, "$1"));
    const rest = all.filter((x) => !x.includes(HIDDEN));
    const parts = [
      ...(hidden.length ? [`${hidden.length} write tool${hidden.length === 1 ? "" : "s"} (${hidden.slice(0, 5).join(", ")}${hidden.length > 5 ? ", ..." : ""}) not offered to this sign-in, which lists the read tools: it was probably granted read access only. Reconnect ${name} and allow write access; if they are still missing then, the vendor removed them`] : []),
      ...(rest.length ? [`${rest.join("; ")}. Update the module to the vendor's current tools, or wait for the vendor to restore them`] : []),
    ];
    const value = `${DRIFT}${parts.join(". Also: ")}`.slice(0, 2000);
    const line = { label: "Tools changed upstream", value, state: "warn" as const, key: `${DRIFT_PREFIX}${createHash("sha256").update(value).digest("hex").slice(0, 16)}` };
    const lines = [...(was.lines ?? []).filter((l) => !l.key?.startsWith(DRIFT_PREFIX)), ...(rows.length ? [line] : [])];
    // A drift the catalog wrote before this one belongs to `problem`; it is moved to the line here, never left to block a resume.
    const problem = was.status === "problem" ? was.problem ?? "it failed its last check" : was.problem && !was.problem.startsWith(DRIFT) ? was.problem : null;
    await reportStatus(tx, d.ws, name, { status: was.status, problem, ...(got.rows[0].unbound === true ? { unbound: true as const } : {}), lines: lines.length ? lines : null, keepSuccess: true });
  }

  // A list read against a revision the registry has replaced (or a connection it no longer resolves the same way) is discarded.
  const currentRevision = (name: string, r: ResolvedConnection): boolean => {
    const now = d.registry.connection(name);
    return now !== undefined && now.module === r.module && now.transport === r.transport;
  };

  async function refreshOne(name: string, r: ResolvedConnection, o: { live: boolean; deadline?: number; strict?: boolean }): Promise<void> {
    const { module: m, decl: c } = r;
    const { live, deadline } = o;
    const vendor = c.transport.kind === "mcp";
    const adapter = c.transport.kind === "adapter";
    // A worker's list is local module code, not a vendor: read it in the non-live pass so its schemas land before start
    // returns. That pass is bounded by `deadline`; a list it could not read leaves the tools unavailable until a refresh.
    const startupLeft = !live && c.transport.kind === "worker" && deadline !== undefined ? Math.min(timeoutOf(name), deadline - Date.now()) : undefined;
    const by = new Map<string, string>();
    const got = (live || c.transport.kind === "worker") && (startupLeft === undefined || startupLeft > 0) ? await listOf(name, r, startupLeft, by) : undefined;
    if (!currentRevision(name, r)) return;
    const strictFailure = o.strict && c.transport.kind === "worker" && Boolean(m.manifest.worker) && got === undefined;
    const listedNow = Array.isArray(got) ? got : undefined;
    const noList = got === "no_list";
    await d.store.tx(async (tx) => {
      const prev = await tx.query("select tools_seen, checked_at, tools_revision from core.connections where workspace_id = $1 and name = $2 for update", [d.ws, name]);
      const before = z.array(Listed).catch([]).parse(prev.rows[0]?.tools_seen);
      // At start the vendor's last complete list is checked against today's manifest before anything is served.
      const listed = listedNow ?? (!live && vendor && prev.rows[0]?.checked_at ? before : undefined);
      const heldRows = await tx.query("select tool, drift, input_schema from core.tools where workspace_id = $1 and connection = $2", [d.ws, name]);
      if (!currentRevision(name, r)) return;
      const held = new Map(heldRows.rows.map((r) => [String(r.tool), typeof r.drift === "string" ? r.drift : null]));
      const stored = new Map(heldRows.rows.map((r): [string, unknown] => [String(r.tool), r.input_schema]));
      if (listed) {
        // Every write the connection declares is missing while its reads are listed: a read-only sign-in, not a vendor's removal.
        const declared = toolsOf(c);
        const writes = declared.filter((t) => t.access !== "read");
        const has = (tool: string) => listed.some((l) => l.name === tool);
        const hidden = vendor && writes.length > 0 && writes.every((t) => !has(t.tool)) && declared.some((t) => t.access === "read" && has(t.tool));
        if (listedNow && (vendor || c.transport.kind === "worker")) {
          await tx.query(
            "update core.connections set tools_seen = $3, checked_at = now(), tools_revision = $4 where workspace_id = $1 and name = $2",
            [d.ws, name, JSON.stringify(listed), c.transport.kind === "worker" ? m.digest : null],
          );
        }
        const rows: { tool: string; drift: string | null; description: string; schema: string; account: string | null }[] = [];
        const familyDrift = new Map<string, string | undefined>();
        for (const t of declared) {
          const up = listed.find((l) => l.name === t.tool);
          // A code connection declares its own tools, so only a vendor's list can drift under the manifest.
          let why: string | undefined;
          if (vendor) {
            const families = familiesOf(c, t.tool);
            // A tool shared by several capabilities is not gone while any of its families is offered.
            const present = families.some((family) => family.names.some((n) => listed.some((l) => l.name === n)));
            const shared = families.some((family) => family.names.length > 1);
            if (!up && shared && present) why = undefined;
            else if (!up && shared) {
              // The vendor lists none of this tool's families: every member carries the primary's one "gone upstream" reason,
              // so none is offered and the connection warning names the capability once.
              const family = families[0] ?? { primary: t.tool, names: [t.tool] };
              const primary = declared.find((x) => x.tool === family.primary) ?? t;
              if (!familyDrift.has(family.primary)) {
                familyDrift.set(family.primary, drift(c, primary, listed.find((l) => l.name === primary.tool), before.find((l) => l.name === primary.tool), held.get(primary.tool) ?? null, hidden));
              }
              why = familyDrift.get(family.primary);
            } else why = drift(c, t, up, before.find((l) => l.name === t.tool), held.get(t.tool) ?? null, hidden);
          }
          const lead = c.lead?.[t.tool];
          let schema = isMap(up?.inputSchema) ? normaliseToolSchema(up.inputSchema) : undefined;
          // The kernel's own account selector, for a connection holding several accounts, unless the vendor takes an
          // `account` of its own (then only the default account is used).
          if (vendor && c.accounts === "many" && isMap(schema)) {
            const props = isMap(schema.properties) ? schema.properties : {};
            // The selector's mark is the kernel's alone: a vendor's own `account` loses any mark it carries.
            const vendorOwn = Object.hasOwn(props, "account");
            const own = isMap(props.account) ? Object.fromEntries(Object.entries(props.account).filter(([k]) => k !== "x-aidenhq")) : props.account;
            schema = { ...schema, properties: { ...props, account: vendorOwn ? own : SELECTOR } };
          }
          // A vendor's or adapter's last schema stands while it lists none; a worker's complete list is the whole truth, and
          // a tool it lists with no schema takes the catalog's default.
          const current = vendor || adapter ? (schema ?? stored.get(t.tool)) : (schema ?? { type: "object" });
          // A tool a model can't call (its name, or a schema that can't be read) is unavailable, with the reason.
          const off = why ?? toolUnavailable(name, t.tool, current);
          rows.push({ tool: t.tool, drift: off ?? null, description: [lead, up?.description].filter(Boolean).join("\n\n"), schema: JSON.stringify(current ?? { type: "object" }), account: by.get(t.tool) ?? null });
        }
        // One statement for the connection's tools, not one per tool.
        if (rows.length) {
          if (!currentRevision(name, r)) return;
          await tx.query(
            // `account`: the sign-in a tool only a second account lists is called with. Only a complete live listing sets it: the stored
            // list read at start carries no account, so it leaves what the last live one found.
            `update core.tools t set drift = r.drift, description = r.description, input_schema = r.schema::jsonb, account = case when $7 then r.account else t.account end
               from unnest($3::text[], $4::text[], $5::text[], $6::text[], $8::text[]) as r(tool, drift, description, schema, account)
              where t.workspace_id = $1 and t.connection = $2 and t.tool = r.tool`,
            [d.ws, name, rows.map((r) => r.tool), rows.map((r) => r.drift), rows.map((r) => r.description), rows.map((r) => r.schema), listedNow !== undefined, rows.map((r) => r.account)],
          );
        }
      } else {
        // With no list to read: a worker connection whose module has no worker can't be called, and a tool's name or
        // stored schema can still make it uncallable. A vendor's own drift stands until its next list. A worker's last
        // complete list stands after a failed later read of the same revision; one that never had a complete list, or
        // whose saved list came from another revision, is held off.
        const noWorker = c.transport.kind === "worker" && !m.manifest.worker ? `module ${m.name} has no worker yet: its tools are not implemented` : undefined;
        const workerList = c.transport.kind === "worker" && m.manifest.worker;
        const hadList = workerList && Boolean(prev.rows[0]?.checked_at) && prev.rows[0]?.tools_revision === m.digest;
        const flagged: { tool: string; drift: string | null }[] = [];
        for (const t of toolsOf(c)) {
          const off = noWorker ?? (workerList && !noList && !hadList ? unreadToolDrift(t.tool) : undefined) ?? toolUnavailable(name, t.tool, stored.get(t.tool));
          if (off || !vendor) flagged.push({ tool: t.tool, drift: off ?? null });
        }
        if (flagged.length) {
          if (!currentRevision(name, r)) return;
          await tx.query(
            "update core.tools t set drift = r.drift from unnest($3::text[], $4::text[]) as r(tool, drift) where t.workspace_id = $1 and t.connection = $2 and t.tool = r.tool",
            [d.ws, name, flagged.map((f) => f.tool), flagged.map((f) => f.drift)],
          );
        }
      }
      await showDrift(tx, name);
    });
    if (strictFailure) throw new Error(`${name}'s tool list could not be read`);
  }

  // One pass at a time (`stop` waits for the one running). One refresh at a time per connection, so a slow list never lands
  // over a newer one; a single connection's refresh waits only for that connection, never behind a whole pass.
  const serial = keyedSerial<string>();
  const PASSES = "passes";
  const lane = (name: string, f: () => Promise<void>) => serial(`connection:${name}`, f);
  let stopped = false;
  // A module's publication needs its catalog written: the failure surfaces to the caller, which keeps its convergence pending.
  const refreshStrict = (module: string): Promise<void> =>
    serial(PASSES, async () => {
      if (!stopped) await pass(true, { module }, true);
    });
  // Adapter lists can wait on a container that is not up; run them outside the serialized pass so they never delay
  // module publication or other connections' lists.
  const adapterPending = new Set<Promise<void>>();
  const adapterRuns = (live: boolean, only: { module?: string; connection?: string }): Promise<void>[] => {
    if (!live || only.module !== undefined) return [];
    const runs: Promise<void>[] = [];
    for (const m of d.registry.modules.values()) {
      for (const [name, c] of Object.entries(m.manifest.connections ?? {})) {
        if (c.transport.kind !== "adapter" || (only.connection !== undefined && name !== only.connection)) continue;
        const r = d.registry.connection(name);
        if (!r) continue;
        const run = lane(name, () => refreshOne(name, r, { live })).catch((err: unknown) => {
          log("error", "modhost", `refreshing ${name}'s tools failed`, err);
        });
        adapterPending.add(run);
        void run.then(() => adapterPending.delete(run));
        runs.push(run);
      }
    }
    return runs;
  };
  const refresh = (o: { live?: boolean; module?: string; connection?: string } = {}): Promise<void> => {
    const live = o.live ?? true;
    if (stopped) return Promise.resolve();
    const only = { ...(o.module === undefined ? {} : { module: o.module }), ...(o.connection === undefined ? {} : { connection: o.connection }) };
    const adapters = adapterRuns(live, only);
    const run = o.connection !== undefined ? pass(live, only) : serial(PASSES, async () => {
      if (!stopped) await pass(live, only);
    });
    return Promise.all([run.catch((err: unknown) => log("error", "modhost", "a tool refresh failed", err)), ...adapters]).then(() => undefined);
  };
  async function pass(live: boolean, only: { module?: string; connection?: string } = {}, strict = false): Promise<void> {
    // The startup pass waits on worker hooks before prepared: bound it, so a broken module's hook cannot hold the kernel
    // past the updater's readiness gate. Every pass refreshes connections together so one slow hook cannot starve the rest.
    const deadline = live ? undefined : Date.now() + START_CATALOG_MS;
    const started: Promise<void>[] = [];
    for (const m of d.registry.modules.values()) {
      if (only.module !== undefined && m.name !== only.module) continue;
      for (const [name, c] of Object.entries(m.manifest.connections ?? {})) {
        if (only.connection !== undefined && name !== only.connection) continue;
        if (live && c.transport.kind === "adapter") continue;
        // Only the connections whose tools the revision's worker lists; vendors' lists stay on the background refresh.
        if (only.module !== undefined && (c.transport.kind === "mcp" || c.transport.kind === "adapter")) continue;
        const r = d.registry.connection(name);
        if (!r) continue;
        const run = lane(name, () => refreshOne(name, r, { live, strict, ...(deadline === undefined ? {} : { deadline }) })).catch((err: unknown) => {
          if (strict) throw err;
          // One vendor's failure never stops the others; the next pass tries again.
          log("error", "modhost", `refreshing ${name}'s tools failed`, err);
        });
        started.push(run);
      }
    }
    const settled = await Promise.allSettled(started);
    // Surface a strict failure only after every connection's refresh has settled, so the serialized pass (which
    // `stop` waits on) does not release while another connection is still reading.
    if (strict) {
      for (const r of settled) if (r.status === "rejected") throw r.reason;
    }
  }
  const timer = setInterval(() => void refresh(), REFRESH_MS);

  return {
    ports: {
      prepare: (ref, c) => prepareIn(ref, c),
      render,
      read: (ref, c) => readIn(ref, c),
    },
    readFor,
    refresh,
    refreshStrict,
    async stop() {
      stopped = true;
      clearInterval(timer);
      // No adapter run starts after `stopped`; waiting for both lanes keeps dependencies open until every list settles.
      await Promise.allSettled([serial(PASSES, async () => undefined), ...adapterPending]);
    },
  };
}
