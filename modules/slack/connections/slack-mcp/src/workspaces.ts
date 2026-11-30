// Several Slack workspaces at once (#1303), as the google module holds several accounts: one sign-in per workspace, each with
// the workspace's own app (Slack's MCP server takes only a workspace's internal app or a Marketplace one), kept in one file:
//   /state/workspaces.json (0600, written whole and atomically, only from here):
//   { primary, bot?, staged?: { client_id, at }, removed: [team_id], workspaces: { <team_id>: { name, domain, client_id, user_id,
//     access_token, refresh_token, expires_at, scope, ... } } }
// The primary is the first workspace connected, or the bot's (slack-live binds it): reads default to it, and it is never replaced
// by another on its own. Each workspace has its own oauth sign-in (src/vendor/oauth.ts, with this file as its store) and its own
// proxy session (src/vendor/proxy.ts, one lazy upstream session each). The public proxy routes every call here (`hooks.call`).
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import { needsOwner, signedIn } from "@aidenhq/sdk/vendor/needs";
import { AuthError, oauth, SignInError, type Auth, type AuthStatus, type OAuthOptions, type SignInFlow, type StoredToken, type TokenStore } from "@aidenhq/sdk/vendor/oauth";
import { createVendorProxy, type Hooks, type VendorProxy } from "@aidenhq/sdk/vendor/proxy";
import { SUMMON_SCOPES, TOOL_SCOPES } from "./slack.js";

export interface Workspace extends StoredToken {
  team_id: string;
  client_id: string;
  name?: string;
  domain?: string;
  user_id?: string;
}

interface File {
  primary?: string;
  /** The workspace the bot lives in (slack-live): the primary, which can't be disconnected while it is. */
  bot?: string;
  /** An app made for a workspace not connected yet: Connect again uses it (after its admins approve it). */
  staged?: { client_id: string; at: string };
  /** Disconnected workspaces whose src_slack rows slack-live hasn't deleted yet. */
  removed: string[];
  workspaces: Record<string, Workspace>;
}

/** The workspaces file: held in memory, every change written whole (one writer, so a rotated token is never lost). */
export function workspacesFile(path: string) {
  const saved = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Partial<File>) : {};
  let data: File = { ...saved, removed: saved.removed ?? [], workspaces: saved.workspaces ?? {} };
  const write = () => {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
  };
  // Every entry keeps its object (a refresh in flight compares it to tell a new sign-in from its own answer).
  const change = (fn: (d: File) => void) => {
    const next: File = { ...data, removed: [...data.removed], workspaces: { ...data.workspaces } };
    fn(next);
    data = next;
    write();
  };
  /** One workspace's sign-in, saved in place; the first one connected becomes the primary. */
  const put = (team: string, w: Workspace) => {
    // Only this workspace's entry is replaced: every other one keeps the object a refresh may be holding.
    // A workspace disconnected and connected again stays `removed` until slack-live has deleted its old rows.
    data = { ...data, workspaces: { ...data.workspaces, [team]: w }, ...(data.primary && data.workspaces[data.primary] ? {} : { primary: team }) };
    write();
  };
  return {
    data: () => data,
    get: (team: string): Workspace | undefined => data.workspaces[team],
    teams: () => Object.keys(data.workspaces),
    primary: () => (data.primary && data.workspaces[data.primary] ? data.primary : undefined),
    put,
    remove(team: string) {
      change((d) => {
        delete d.workspaces[team];
        if (d.primary === team) delete d.primary;
        if (d.bot === team) delete d.bot;
        d.removed = [...new Set([...d.removed, team])];
      });
    },
    purged: (team: string) => (data.removed.includes(team) ? (change((d) => void (d.removed = d.removed.filter((t) => t !== team))), true) : false),
    /** The bot's workspace becomes the primary, once its sign-in is here: whether it is now. An empty `team` clears the bot flag
     * (the bot was removed): the primary stays where it is, so that workspace's sign-in can be disconnected like any other. */
    bind(team: string): boolean {
      if (!team) {
        if (data.bot !== undefined) change((d) => void delete d.bot);
        return true;
      }
      if (!data.workspaces[team]) return false;
      if (data.primary !== team || data.bot !== team) change((d) => void ((d.primary = team), (d.bot = team)));
      return true;
    },
    stage: (client_id: string | undefined) => change((d) => void (client_id ? (d.staged = { client_id, at: new Date().toISOString() }) : delete d.staged)),
    /** A store for oauth: this workspace's entry. A write naming another workspace saves nothing. */
    store(team: string): TokenStore {
      return {
        read: () => data.workspaces[team],
        write: (t) => {
          if (t.team_id !== undefined && t.team_id !== team) throw new SignInError("Slack answered for another workspace; nothing changed");
          const prev = data.workspaces[team];
          if (!prev) throw new AuthError("that Slack workspace was disconnected");
          put(team, { ...prev, ...t, team_id: team, client_id: prev.client_id });
        },
      };
    },
  };
}
export type WorkspacesFile = ReturnType<typeof workspacesFile>;

/** Who a token is: auth.test's team, its name and address, and the user (no scope needed). */
export async function whoIs(token: string, fetchImpl: typeof fetch = fetch): Promise<{ team_id: string; user_id: string; name?: string; domain?: string }> {
  const r = (await (await fetchImpl("https://slack.com/api/auth.test", { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })).json()) as Record<string, unknown>;
  if (r.ok !== true || typeof r.team_id !== "string" || typeof r.user_id !== "string") throw new Error(`auth.test: ${String(r.error ?? "no team")}`);
  const domain = typeof r.url === "string" ? /^https:\/\/([a-z0-9.-]+)\.slack\.com\/?$/i.exec(r.url)?.[1] : undefined;
  return { team_id: r.team_id, user_id: r.user_id, ...(typeof r.team === "string" ? { name: r.team } : {}), ...(domain ? { domain } : {}) };
}

/**
 * The single sign-in (token.json, client id in the slack_client_id secret) folded into the workspaces file once. token.json is
 * deleted only after the file holding it is written; a sign-in Slack can't name yet stays where it is and is tried again.
 */
export async function adoptTokenFile(stateDir: string, ws: WorkspacesFile, clientId: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  const file = join(stateDir, "token.json");
  if (!existsSync(file)) return undefined;
  const t = JSON.parse(readFileSync(file, "utf8")) as StoredToken & { team_id?: string; user_id?: string };
  // The sign-in names its workspace (Slack's answer kept it); its name and address are read now, or later (`describe`) when an
  // expired access token can't answer before it is refreshed.
  const who = await whoIs(t.access_token, fetchImpl).catch((err: Error) => {
    if (!t.team_id) throw err;
    return undefined;
  });
  const team = t.team_id ?? who!.team_id;
  if (who && who.team_id !== team) throw new Error("token.json names another workspace than Slack does");
  const client = typeof t.client_id === "string" && t.client_id ? t.client_id : clientId;
  ws.put(team, { ...t, team_id: team, client_id: client, ...(t.user_id ?? who?.user_id ? { user_id: t.user_id ?? who?.user_id } : {}), ...(who?.name ? { name: who.name } : {}), ...(who?.domain ? { domain: who.domain } : {}) });
  // What this service posted for agents (posted.ts) was the primary's: kept, under its workspace.
  if (existsSync(join(stateDir, "posted.json"))) renameSync(join(stateDir, "posted.json"), join(stateDir, `posted-${team}.json`));
  unlinkSync(file);
  return team;
}

/** The four searches that run in every workspace when no `workspace` is given. */
export const FAN_OUT = new Set(["slack_search_public", "slack_search_public_and_private", "slack_search_channels", "slack_search_users"]);
/** A merged search's continuation: the per-workspace cursors, opaque to the caller. */
const CURSOR = "ws1:";
const FAN_OUT_MS = 45_000;
/** The merged answer's budget (tool replies stay under about 8k characters), shared between the workspaces that answered. */
const REPLY_BUDGET = 7_000;

export const WORKSPACE_ARG = {
  type: "string",
  description: "Slack workspace (team id, as results name it). Default: the primary; a search covers every workspace when it is left out.",
} as const;

const refusal = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const textOf = (r: CallToolResult) => (r.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");

/** One search answer as its results and next cursor: Slack's JSON (`results`, `pagination_info` naming the cursor), else the text as it came. */
export function searchPage(r: CallToolResult): { results: string; next_cursor?: string } {
  const text = textOf(r);
  try {
    const j = JSON.parse(text) as { results?: unknown; pagination_info?: unknown };
    if (typeof j.results === "string") {
      const next = typeof j.pagination_info === "string" ? /cursor `([^`]+)`/.exec(j.pagination_info)?.[1] : undefined;
      return { results: j.results, ...(next ? { next_cursor: next } : {}) };
    }
  } catch { /* not JSON: kept as text */ }
  return { results: text };
}

export interface WorkspacesOptions {
  stateDir: string;
  mcpUrl: string;
  log: Logger;
  /** The setup flow's app (slack_client_id): the first workspace's, or the primary's when it is replaced. */
  clientId: () => string;
  /** The oauth options every workspace shares (endpoints, scopes, Slack's answer shape). */
  oauth: Pick<OAuthOptions, "endpoints" | "scopes" | "resource" | "tokenAnswer">;
  /** The scopes pre-selected for a workspace other than the bot's (its app is made from the basic manifest). */
  readScopes: string[];
  /** /mcp/read's tools (READ_TOOLS). */
  reads: string[];
  /** Each workspace's own argument and result hooks (posted.ts, the draft and search rules). */
  hooks: (team: string) => Pick<Hooks, "args" | "result">;
  /**
   * A sign-in the public proxy's own session was opened from changed: a workspace's grant was saved or removed, or the primary
   * moved. That session (the one /auth/check and the tool list use) is retired, so it is opened again from the sign-in there now.
   */
  sessionChanged?: () => void;
  fetchImpl?: typeof fetch;
}

/** The workspaces: their sign-ins, their sessions, the board's view of them and the router every call goes through. */
export function workspaces(o: WorkspacesOptions) {
  const ws = workspacesFile(join(o.stateDir, "workspaces.json"));
  const fetchImpl = o.fetchImpl ?? fetch;
  const since = new Date().toISOString();
  const label = (team: string) => ws.get(team)?.name ?? team;
  const base = (client: () => { id: string } | undefined, store: TokenStore): Auth =>
    oauth({ name: "Slack", mcpUrl: o.mcpUrl, stateDir: o.stateDir, client, ...o.oauth, store, fetchImpl });

  // One sign-in and one session per workspace, made on first use and kept while it is connected.
  const live = new Map<string, { auth: Auth; proxy: VendorProxy }>();
  function team(id: string) {
    let t = live.get(id);
    if (!t) {
      const auth = base(() => { const c = ws.get(id)?.client_id; return c ? { id: c } : undefined; }, ws.store(id));
      const proxy = createVendorProxy({
        name: "Slack",
        upstream: new URL(o.mcpUrl),
        auth,
        log: o.log.child({ team: id }),
        reads: o.reads,
        caller: async () => { throw new Error("a workspace session takes no calls of its own"); },
        instructions: "",
        hooks: o.hooks(id),
      });
      t = { auth, proxy };
      live.set(id, t);
    }
    return t;
  }
  const primaryAuth = () => { const p = ws.primary(); return p ? team(p).auth : undefined; };

  // Sign-ins in flight, by their state: each its own oauth run, saving into the workspace it turns out to be (or must be).
  const flows = new Map<string, { flow: SignInFlow; landed: () => string | undefined; client: string; expires: number }>();
  const signIn: SignInFlow = {
    async scopes(target) {
      const offer = await base(() => undefined, { read: () => undefined, write: () => {} }).signIn!.scopes();
      // A workspace that isn't the bot's: its app is the basic one, so what the bot's summoning adds isn't asked for.
      const other = Boolean(target?.client_id) || (target?.account !== undefined && target.account !== (ws.data().bot ?? ws.primary()));
      return other ? { supported: offer.supported, recommended: o.readScopes.filter((s) => offer.supported.includes(s)) } : offer;
    },
    async start(redirectUri, scopes, target) {
      const primary = ws.primary();
      // Reconnect a workspace (with its own app), add one (with the app made in it), or Connect alone: the primary (or the first
      // workspace) with the setup flow's app, which is the primary's (the bot's app, or one an organisation or the owner
      // replaced it with), still bound to the primary's workspace.
      const account = target?.account ?? (target?.client_id ? undefined : primary);
      if (account && !ws.get(account)) throw new SignInError(`${account} isn't a connected Slack workspace`);
      const client = target?.client_id ?? (target?.account ? ws.get(account!)!.client_id : o.clientId() || (account ? ws.get(account)!.client_id : ""));
      if (!client) throw new SignInError("Slack's app isn't set up: make it on the setup page (#/setup/slack) first");
      let landed: string | undefined;
      const flow = base(() => ({ id: client }), {
        read: () => (landed ? ws.get(landed) : undefined),
        write: (t) => {
          const id = typeof t.team_id === "string" ? t.team_id : undefined;
          if (!id) throw new SignInError("Slack didn't say which workspace this sign-in is for; nothing changed");
          // The workspace a reconnect is for, and no other: a sign-in to another one replaces nothing.
          if (account && id !== account) throw new SignInError(`you signed in to another Slack workspace than ${label(account)}; nothing changed`);
          const prev = ws.get(id);
          ws.put(id, { ...(prev ? { name: prev.name, domain: prev.domain } : {}), ...t, team_id: id, client_id: client } as Workspace);
          landed = id;
        },
      }).signIn!;
      const { url } = await flow.start(redirectUri, scopes);
      const state = new URL(url).searchParams.get("state")!;
      const now = Date.now();
      for (const [k, f] of flows) if (f.expires < now) flows.delete(k);
      flows.set(state, { flow, landed: () => landed, client, expires: now + 10 * 60_000 });
      // An app made for a workspace not connected yet is kept, so Connect again (after its admins approve it) uses it.
      if (target?.client_id) ws.stage(client);
      return { url };
    },
    async finish(state, code) {
      const f = flows.get(state);
      flows.delete(state);
      if (!f) throw new SignInError("this sign-in link expired or was already used; start again from the board");
      // The new grant is saved by now: its session is retired before anything else is read with it, so a slow auth.test never leaves
      // the old session answering calls under the previous token.
      await f.flow.finish(state, code);
      const id = f.landed()!;
      if (ws.data().staged?.client_id === f.client) ws.stage(undefined);
      const fresh = team(id);
      // Its name and address, for results and permalinks (auth.test needs no scope).
      await whoIs(ws.get(id)!.access_token, fetchImpl).then(
        (who) => ws.put(id, { ...ws.get(id)!, name: who.name ?? ws.get(id)!.name, domain: who.domain ?? ws.get(id)!.domain, user_id: ws.get(id)!.user_id ?? who.user_id }),
        (err: Error) => o.log.warn({ team: id, err: err.message }, "couldn't read the new Slack workspace's name"),
      );
      // A session this proxy itself had (a reconnect): retired and opened again from the new grant, now that its name is read.
      fresh.auth.mark("ok");
      await fresh.proxy.signedIn();
      // The public proxy's own session may have been opened from this grant too (it is the primary's): it is reopened as well.
      o.sessionChanged?.();
      o.log.info({ team: id }, "Slack workspace connected");
    },
  };

  /**
   * The bot's workspace bound (relay's POST /internal/primary): when that moves the primary, the public proxy's session (which
   * listed the tools through the old workspace's sign-in) is retired, so the board's Test connection opens one from the sign-in
   * that supplies credentials now. An empty team clears the bot flag and moves nothing.
   */
  const bindPrimary = (bound: string): boolean => {
    const was = ws.primary();
    const ok = ws.bind(bound);
    if (ok && was !== ws.primary()) o.sessionChanged?.();
    return ok;
  };

  /** The public proxy's sign-in: the primary's for its own session (the tool list) and state; sign-in and disconnect for every workspace. */
  const auth: Auth = {
    headers: () => (primaryAuth() ?? { headers: () => Promise.reject(new AuthError("Slack isn't connected yet (Connect on the board)")) }).headers(),
    refresh: async () => primaryAuth()?.refresh(),
    status: (): AuthStatus => primaryAuth()?.status() ?? { state: "missing", since },
    mark: (state, detail) => primaryAuth()?.mark(state, detail),
    refused: async () => (await primaryAuth()?.refused?.()) ?? true,
    signedIn: () => ws.teams().length > 0,
    signIn,
    async disconnect(account) {
      if (!account || !ws.get(account)) throw new SignInError("say which connected Slack workspace to disconnect");
      const primary = ws.primary();
      if (account === primary && ws.data().bot === account) throw new SignInError(`${label(account)} is where Aiden's bot lives; it stays connected while the bot does`);
      if (account === primary && ws.teams().length > 1) throw new SignInError(`${label(account)} is the primary workspace; disconnect the others first`);
      const token = ws.get(account)!.access_token;
      ws.remove(account);
      // Its session is retired with the sign-in gone (nothing can reconnect it).
      void live.get(account)?.proxy.signedIn();
      live.delete(account);
      // Revoked at Slack too, best effort: the token is gone from here either way.
      await fetchImpl("https://slack.com/api/auth.revoke", { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      o.sessionChanged?.();
      o.log.info({ team: account }, "Slack workspace disconnected");
    },
  };

  /** The board's view: each workspace and its state, an app waiting for approval, and what a refused sign-in means. */
  function status() {
    const primary = ws.primary();
    const accounts = ws.teams().map((id) => {
      const s = team(id).auth.status().state;
      const w = ws.get(id)!;
      const pinned = id === primary && (ws.data().bot === id || ws.teams().length > 1);
      return {
        id,
        label: w.name ?? id,
        ...(w.domain ? { detail: `${w.domain}.slack.com` } : {}),
        state: s === "ok" || s === "expired" ? s : "unknown",
        primary: id === primary,
        ...(typeof w.scope === "string" ? { scope: w.scope } : {}),
        ...(id === primary && ws.data().bot === id ? { note: "Aiden's bot lives here" } : {}),
        disconnect: !pinned,
      };
    });
    const into = primary ? ` Or ask them to share the channels you need into ${label(primary)} with Slack Connect: Aiden already reads those.` : "";
    return { accounts, ...(ws.data().staged ? { staged: { client_id: ws.data().staged!.client_id } } : {}), blocked: `This workspace's admins approve apps. Ask them to approve it, then press Connect again.${into}` };
  }

  /** A failure in one workspace: what only the owner can fix names that workspace (the kernel keeps each one's state), else a plain error. */
  function failure(id: string, err: unknown): CallToolResult {
    const state = team(id).auth.status().state;
    if (state === "expired" || (err instanceof AuthError && state !== "ok")) return needsOwner({ cause: state === "expired" ? "expired" : "not_connected", account: id, detail: `Slack's sign-in to ${label(id)} stopped working: the owner reconnects that workspace on the board.` });
    return refusal(`Slack (${label(id)}) error: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
  }

  /**
   * Whether this workspace's own session advertises `name` (and, on the read endpoint, as a read): asked of the session the call will
   * use, so a healthy workspace's search is never refused because another workspace's sign-in failed. Undefined when the session
   * couldn't list its tools (the caller then answers "unknown", a retry).
   */
  async function advertises(id: string, name: string, readOnly: boolean): Promise<boolean | undefined> {
    const t = team(id);
    const list = await t.proxy.list().catch(() => undefined);
    if (!list) return undefined;
    const tool = list.find((x: Tool) => x.name === name);
    if (!tool) return false;
    return !readOnly || (o.reads.includes(name) && tool.annotations?.readOnlyHint === true);
  }

  async function one(id: string, name: string, args: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult> {
    // A write this workspace's session doesn't list is a tool Slack withholds from the sign-in's scopes, not one it lacks: the
    // kernel already declared, granted and recorded it, so answer with the scope the owner adds (needs.ts), never the vendor's
    // "Slack doesn't offer". A tool with no mapped scope gets a refusal naming the missing capability. Reads are the kernel's to
    // check, and a session that couldn't list its tools is asked upstream (a genuine error there still comes back as one).
    if (!readOnly && (await advertises(id, name, false)) === false) {
      const scope = TOOL_SCOPES[name];
      if (scope) {
        return needsOwner({
          cause: "scope",
          scope,
          account: id,
          // The advanced tier pre-selects only chat:write and reactions:write (SUMMON_SCOPES): it is the alternative just for those.
          detail: `The Slack sign-in for ${label(id)} is missing ${scope}, so Slack doesn't serve ${name}; add ${scope} to the app's User Token Scopes and Connect again${SUMMON_SCOPES.includes(scope) ? ", or connect with the advanced tier, which includes it" : ""}.`,
        });
      }
      if (!scope) return refusal(`Slack (${label(id)}) doesn't serve ${name} for this sign-in: its user token scopes don't grant the capability ${name} needs; add that scope to the app's User Token Scopes and Connect again.`);
    }
    try {
      const r = await team(id).proxy.call(name, args, readOnly);
      return r.isError ? r : signedIn(r, id);
    } catch (err) {
      return failure(id, err);
    }
  }

  /** A search in every workspace (or those a merged cursor continues), each answer labelled with its workspace. */
  async function fanOut(name: string, args: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult> {
    let cursors: Record<string, string> | undefined;
    if (typeof args.cursor === "string" && args.cursor.startsWith(CURSOR)) {
      try { cursors = JSON.parse(Buffer.from(args.cursor.slice(CURSOR.length), "base64url").toString("utf8")) as Record<string, string>; } catch { return refusal("That cursor isn't one this search gave."); }
    }
    const ids = cursors ? Object.keys(cursors).filter((t) => ws.get(t)) : ws.teams();
    // The page each workspace was reading: kept in the merged cursor it hands back, so a page that failed is retried as the page
    // it was, not dropped (a workspace whose answer errored keeps its own cursor and is asked it again next time).
    const asked: Record<string, string | undefined> = cursors ?? {};
    const answers = await Promise.all(ids.map(async (id) => {
      const from = cursors?.[id];
      const call = one(id, name, { ...args, ...(from ? { cursor: from } : {}) }, readOnly);
      const timeout = new Promise<CallToolResult>((r) => setTimeout(() => r(refusal(`Slack (${label(id)}) didn't answer within ${FAN_OUT_MS / 1000} s`)), FAN_OUT_MS).unref());
      return { id, r: await Promise.race([call, timeout]) };
    }));
    const ok = answers.filter((a) => !a.r.isError);
    if (!ok.length) {
      // Nothing answered: one workspace's own answer as it is (a need names its workspace), else every reason.
      if (answers.length === 1) return answers[0]!.r;
      return refusal(`No Slack workspace answered: ${answers.map((a) => `${label(a.id)} (${a.id}): ${textOf(a.r).slice(0, 200)}`).join("; ")}`);
    }
    const share = Math.floor(REPLY_BUDGET / answers.length);
    const next: Record<string, string> = {};
    const out = answers.map(({ id, r }) => {
      const workspace = { team_id: id, name: label(id) };
      // A workspace that errored (or timed out) keeps the page it was reading in the merged cursor, so paging on asks it that page
      // again: its remaining results are never dropped from the search.
      if (r.isError) {
        // Kept where it was: the page it was reading, or the start ("" names its first page) when it failed on that one, so
        // the next continuation asks it again instead of leaving its results out of the search.
        next[id] = asked[id] ?? "";
        return { workspace, error: textOf(r).slice(0, 300) };
      }
      const page = searchPage(r);
      if (page.next_cursor) next[id] = page.next_cursor;
      // A page longer than its share is cut: the way to read it whole is this same page, asked with the cursor that produced it
      // (none on the first page), not the next page's cursor, which would skip what was cut.
      const back = asked[id] ? ` and cursor "${asked[id]}"` : "";
      return { workspace, results: page.results.length > share ? `${page.results.slice(0, share)}… (cut: repeat this search with workspace "${id}"${back} for this page in full)` : page.results };
    });
    const body = {
      workspaces: out,
      ...(Object.keys(next).length ? { next_cursor: `${CURSOR}${Buffer.from(JSON.stringify(next)).toString("base64url")}` } : {}),
      note: "Results are per workspace: pass its team_id as `workspace` to read a channel, thread, message or person there.",
    };
    const result: CallToolResult = { content: [{ type: "text", text: JSON.stringify(body) }] };
    // The whole connection is proved only when every workspace answered; one that did names itself; a mix proves nothing.
    return ok.length === answers.length ? signedIn(result) : ok.length === 1 ? signedIn(result, ok[0]!.id) : result;
  }

  /** The router (the public proxy's `hooks.call`): `workspace` picks one; a search without it runs in every workspace. */
  async function call(name: string, raw: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult> {
    const { workspace, ...args } = raw;
    if (workspace !== undefined && (typeof workspace !== "string" || !workspace)) return refusal("`workspace` is a Slack team id (results name it).");
    if (!workspace && FAN_OUT.has(name) && (ws.teams().length > 1 || (typeof args.cursor === "string" && args.cursor.startsWith(CURSOR)))) return fanOut(name, args, readOnly);
    const id = (workspace as string | undefined) ?? ws.primary();
    if (!id) return needsOwner({ cause: "not_connected", detail: "Slack isn't connected: the owner signs in from the board." });
    if (!ws.get(id)) return refusal(`No connected Slack workspace is ${id}. Connected: ${ws.teams().map((t) => `${label(t)} (${t})`).join(", ")}.`);
    // A write filed for review is replayed with the arguments it was filed with, and the default workspace can change before it is
    // approved (the sole one disconnected, another connected and made primary): it names its workspace here, so the approved write
    // lands where the owner saw it, whatever is primary then. Hence every write names one, even with a single workspace connected.
    if (!readOnly && workspace === undefined && !o.reads.includes(name)) return refusal(`A Slack write names the workspace it is for with \`workspace\` (a team id), so its approval can't move to another workspace. Connected: ${ws.teams().map((t) => `${label(t)} (${t})`).join(", ")}.`);
    // A merged search's cursor continued with `workspace` (a page that was cut) is that workspace's own cursor, not a proxy one.
    const merged = typeof args.cursor === "string" && args.cursor.startsWith(CURSOR);
    let cursor = args.cursor;
    if (merged) {
      let cursors: Record<string, string> | undefined;
      try { cursors = JSON.parse(Buffer.from((args.cursor as string).slice(CURSOR.length), "base64url").toString("utf8")) as Record<string, string>; } catch { return refusal("That cursor isn't one this search gave."); }
      cursor = cursors[id];
      if (cursor === undefined) return refusal(`That cursor has no further page for ${label(id)}; repeat the search without it to read its first page.`);
    }
    return one(id, name, merged ? { ...args, cursor } : args, readOnly);
  }

  /** Every tool takes `workspace`. */
  const tools = (list: Tool[]): Tool[] => list.map((t) => ({ ...t, inputSchema: { ...t.inputSchema, properties: { ...(t.inputSchema.properties ?? {}), workspace: WORKSPACE_ARG } } }));

  /** Names and addresses a sign-in couldn't read when it landed (permalinks and src_slack need the address): asked again. */
  async function describe() {
    for (const id of ws.teams()) {
      const w = ws.get(id)!;
      if (w.name && w.domain && w.user_id) continue;
      try {
        const who = await whoIs((await team(id).auth.headers()).authorization!.replace(/^Bearer /, ""), fetchImpl);
        const now = ws.get(id);
        if (now) ws.put(id, { ...now, name: now.name ?? who.name, domain: now.domain ?? who.domain, user_id: now.user_id ?? who.user_id });
      } catch (err) {
        o.log.warn({ team: id, err: (err as Error).message }, "couldn't read a Slack workspace's name and address");
      }
    }
  }

  return { file: ws, team, auth, status, call, tools, label, describe, bindPrimary, advertises };
}
