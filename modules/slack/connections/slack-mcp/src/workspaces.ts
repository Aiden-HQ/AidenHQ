// Several Slack workspaces at once, as the google module holds several accounts: one sign-in per workspace, each with the workspace's own app (Slack's MCP server takes only a workspace's internal app or a Marketplace one), kept in /state/workspaces.json (0600, written whole and atomically, only from here):
//   { primary, bot?, staged?: { client_id, at }, removed: [team_id], workspaces: { <team_id>: { name, domain, client_id, user_id, access_token, refresh_token, expires_at, scope, ... } } }
// The primary is the first workspace connected, or the bot's (slack-live binds it): reads default to it and another never replaces it on its own. Each workspace has its own oauth sign-in (src/vendor/oauth.ts, this file as its store) and proxy session (src/vendor/proxy.ts, one lazy upstream session each); the public proxy routes every call here (`hooks.call`).
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import { needsOwner, signedIn } from "@aidenhq/sdk/vendor/needs";
import { AuthError, oauth, SignInError, type Auth, type AuthStatus, type OAuthOptions, type SignInFlow, type StoredToken, type TokenStore } from "@aidenhq/sdk/vendor/oauth";
import { canSaveState, saveState, type StateOptions } from "@aidenhq/sdk/state-secrets";
import { createVendorProxy, type Hooks, type VendorProxy } from "@aidenhq/sdk/vendor/proxy";
import { addDeclaredWrites, SUMMON_SCOPES, TOOL_SCOPES } from "./slack.js";

export interface Workspace extends StoredToken {
  team_id: string;
  client_id: string;
  name?: string;
  domain?: string;
  user_id?: string;
}

interface File {
  primary?: string;
  bot?: string;
  staged?: { client_id: string; at: string };
  removed: string[];
  workspaces: Record<string, Workspace>;
}

/** Every change is saved before it is visible and answers once saved: through the kernel into the module's own secret store (it holds the tokens), or beside the reads where this process has no key (a dev or test run). One change at a time, each built from what the last left. */
export function workspacesFile(path: string, state?: StateOptions) {
  const saved = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Partial<File>) : {};
  let data: File = { ...saved, removed: saved.removed ?? [], workspaces: saved.workspaces ?? {} };
  const persist = async (d: File) => {
    const text = JSON.stringify(d, null, 2);
    if (canSaveState(state)) return void (await saveState(basename(path), text, state));
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  };
  let queue: Promise<unknown> = Promise.resolve();
  const commit = <T>(fn: (cur: File) => { next: File; result: T }): Promise<T> => {
    const run = queue.then(async () => {
      const { next, result } = fn(data);
      if (next !== data) {
        await persist(next);
        data = next;
      }
      return result;
    });
    // ignore: the lock's tail ignores a failed step; its own caller gets the error
    queue = run.catch(() => undefined);
    return run;
  };
  // Every entry keeps its object (a refresh in flight compares it to tell a new sign-in from its own answer).
  const change = (fn: (d: File) => void) =>
    commit((cur) => {
      const next: File = { ...cur, removed: [...cur.removed], workspaces: { ...cur.workspaces } };
      fn(next);
      return { next, result: undefined };
    });
  // Only this workspace's entry is replaced: every other one keeps the object a refresh may be holding.
  // A workspace disconnected and connected again stays `removed` until slack-live has deleted its old rows.
  const put = (team: string, w: Workspace) =>
    commit((cur) => ({ next: { ...cur, workspaces: { ...cur.workspaces, [team]: w }, ...(cur.primary && cur.workspaces[cur.primary] ? {} : { primary: team }) }, result: undefined }));
  return {
    data: () => data,
    get: (team: string): Workspace | undefined => data.workspaces[team],
    teams: () => Object.keys(data.workspaces),
    primary: () => (data.primary && data.workspaces[data.primary] ? data.primary : undefined),
    put,
    /** Name, address and user id read later: applied to the entry as it is when the save runs, and skipped if the workspace is gone. */
    patch: (team: string, fn: (w: Workspace) => Partial<Workspace>) =>
      commit((cur) => {
        const w = cur.workspaces[team];
        return { next: w ? { ...cur, workspaces: { ...cur.workspaces, [team]: { ...w, ...fn(w) } } } : cur, result: undefined };
      }),
    remove: (team: string) =>
      change((d) => {
        delete d.workspaces[team];
        if (d.primary === team) delete d.primary;
        if (d.bot === team) delete d.bot;
        d.removed = [...new Set([...d.removed, team])];
      }),
    purged: (team: string) => commit((cur) => (cur.removed.includes(team) ? { next: { ...cur, removed: cur.removed.filter((t) => t !== team) }, result: true } : { next: cur, result: false })),
    /** The bot's workspace becomes the primary once its sign-in is here. An empty `team` clears the bot flag (the bot was removed); the primary stays, so that workspace can be disconnected like any other. */
    bind: (team: string) =>
      commit((cur) => {
        if (!team) {
          const { bot: _bot, ...rest } = cur;
          return { next: cur.bot !== undefined ? rest : cur, result: true };
        }
        if (!cur.workspaces[team]) return { next: cur, result: false };
        return { next: cur.primary !== team || cur.bot !== team ? { ...cur, primary: team, bot: team } : cur, result: true };
      }),
    stage: (client_id: string | undefined) => change((d) => void (client_id ? (d.staged = { client_id, at: new Date().toISOString() }) : delete d.staged)),
    store(team: string): TokenStore {
      return {
        read: () => data.workspaces[team],
        write: async (t) => {
          if (t.team_id !== undefined && t.team_id !== team) throw new SignInError("Slack answered for another workspace; nothing changed");
          const asked = data.workspaces[team];
          // Checked and applied inside the one queued change: a disconnect or a reconnect that committed meanwhile is never undone by a refresh of the grant it replaced.
          await commit((cur) => {
            const prev = cur.workspaces[team];
            if (!prev) throw new AuthError("that Slack workspace was disconnected");
            if (asked && (prev.access_token !== asked.access_token || prev.refresh_token !== asked.refresh_token)) throw new AuthError("that Slack workspace was signed in again meanwhile");
            return { next: { ...cur, workspaces: { ...cur.workspaces, [team]: { ...prev, ...t, team_id: team, client_id: prev.client_id } } }, result: undefined };
          });
        },
      };
    },
  };
}
type WorkspacesFile = ReturnType<typeof workspacesFile>;

async function whoIs(token: string, fetchImpl: typeof fetch = fetch): Promise<{ team_id: string; user_id: string; name?: string; domain?: string }> {
  const r = (await (await fetchImpl("https://slack.com/api/auth.test", { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })).json()) as Record<string, unknown>;
  if (r.ok !== true || typeof r.team_id !== "string" || typeof r.user_id !== "string") throw new Error(`auth.test: ${String(r.error ?? "no team")}`);
  const domain = typeof r.url === "string" ? /^https:\/\/([a-z0-9.-]+)\.slack\.com\/?$/i.exec(r.url)?.[1] : undefined;
  return { team_id: r.team_id, user_id: r.user_id, ...(typeof r.team === "string" ? { name: r.team } : {}), ...(domain ? { domain } : {}) };
}

/** Folds the single sign-in (token.json, client id in the slack_client_id secret) into the workspaces file once; token.json is deleted only after the file is written; a sign-in Slack can't name yet stays and is retried. */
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
  await ws.put(team, { ...t, team_id: team, client_id: client, ...(t.user_id ?? who?.user_id ? { user_id: t.user_id ?? who?.user_id } : {}), ...(who?.name ? { name: who.name } : {}), ...(who?.domain ? { domain: who.domain } : {}) });
  // What this service posted for agents (posted.ts) was the primary's: kept, under its workspace.
  if (existsSync(join(stateDir, "posted.json"))) renameSync(join(stateDir, "posted.json"), join(stateDir, `posted-${team}.json`));
  unlinkSync(file);
  return team;
}

const FAN_OUT = new Set(["slack_search_public", "slack_search_public_and_private", "slack_search_channels", "slack_search_users"]);
const CURSOR = "ws1:";
const FAN_OUT_MS = 45_000;
/** The merged answer's budget (tool replies stay under about 8k characters), shared between the workspaces that answered. */
const REPLY_BUDGET = 7_000;

const WORKSPACE_ARG = {
  type: "string",
  description: "Slack workspace (team id, as results name it). Default: the primary; a search covers every workspace when it is left out.",
} as const;

const refusal = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const textOf = (r: CallToolResult) => (r.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");

export function searchPage(r: CallToolResult): { results: string; next_cursor?: string } {
  const text = textOf(r);
  try {
    const j = JSON.parse(text) as { results?: unknown; pagination_info?: unknown };
    if (typeof j.results === "string") {
      const next = typeof j.pagination_info === "string" ? /cursor `([^`]+)`/.exec(j.pagination_info)?.[1] : undefined;
      return { results: j.results, ...(next ? { next_cursor: next } : {}) };
    }
  } catch { /* ignore: not JSON: kept as text */ }
  return { results: text };
}

interface WorkspacesOptions {
  stateDir: string;
  mcpUrl: string;
  log: Logger;
  clientId: () => string;
  /** Hosted: the app's client secret, the v2 authorize address and where the bot token of a grant goes (hosted.ts). Absent: the owner-only PKCE sign-in. */
  hosted?: { clientSecret: () => string; authorize: (url: string) => string; saveBot: (token: string) => Promise<void> };
  oauth: Pick<OAuthOptions, "endpoints" | "scopes" | "resource" | "tokenAnswer" | "boardUrl">;
  readScopes: string[];
  reads: string[];
  hooks: (team: string) => Pick<Hooks, "args" | "result">;
  /** A sign-in the public proxy's own session was opened from changed (a grant saved or removed, or the primary moved): that session (used by /auth/check and the tool list) is retired and reopened from the sign-in there now. */
  sessionChanged?: () => void;
  fetchImpl?: typeof fetch;
}

export function workspaces(o: WorkspacesOptions) {
  const ws = workspacesFile(join(o.stateDir, "workspaces.json"));
  const fetchImpl = o.fetchImpl ?? fetch;
  const since = new Date().toISOString();
  const label = (team: string) => ws.get(team)?.name ?? team;
  const base = (client: () => { id: string } | undefined, store: TokenStore): Auth =>
    oauth({ name: "Slack", mcpUrl: o.mcpUrl, stateDir: o.stateDir, client, ...o.oauth, store, fetchImpl });

  const live = new Map<string, { auth: Auth; proxy: VendorProxy }>();
  // The declared writes each session only stands in for: `advertises` must not read a stand-in back as served.
  const standIns = new Map<string, Set<string>>();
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
        hooks: {
          ...o.hooks(id),
          async connected(_client, tools) {
            const added = addDeclaredWrites(tools);
            // Published only when this connect becomes the session, like the session's own tool list.
            return () => void standIns.set(id, new Set(added));
          },
        },
      });
      t = { auth, proxy };
      live.set(id, t);
    }
    return t;
  }
  const primaryAuth = () => { const p = ws.primary(); return p ? team(p).auth : undefined; };

  const flows = new Map<string, { flow: SignInFlow; landed: () => string | undefined; bot: () => string | undefined; client: string; expires: number }>();
  const signIn: SignInFlow = {
    async scopes(target) {
      const offer = await base(() => undefined, { read: () => undefined, write: () => {} }).signIn!.scopes();
      // A workspace that isn't the bot's: its app is the basic one, so what the bot's summoning adds isn't asked for.
      const other = Boolean(target?.client_id) || (target?.account !== undefined && target.account !== (ws.data().bot ?? ws.primary()));
      return other ? { supported: offer.supported, recommended: o.readScopes.filter((s) => offer.supported.includes(s)) } : offer;
    },
    async start(redirectUri, scopes, target) {
      if (o.hosted && target?.client_id) throw new SignInError("this hosted instance has one Slack app: other workspaces join through it, not another app");
      const primary = ws.primary();
      // Reconnect a workspace (with its own app), add one (with the app made in it), or Connect alone: the setup flow's app, which is the primary's, still bound to the primary's workspace.
      const account = target?.account ?? (target?.client_id ? undefined : primary);
      if (account && !ws.get(account)) throw new SignInError(`${account} isn't a connected Slack workspace`);
      const client = target?.client_id ?? (target?.account ? ws.get(account!)!.client_id : o.clientId() || (account ? ws.get(account)!.client_id : ""));
      if (!client) throw new SignInError("Slack's app isn't set up: make it on the setup page (#/setup/slack) first");
      let landed: string | undefined, bot: string | undefined;
      const secret = o.hosted?.clientSecret();
      const flow = base(() => ({ id: client, ...(secret ? { secret } : {}) }), {
        read: () => (landed ? ws.get(landed) : undefined),
        write: async ({ bot_token, ...t }) => {
          if (typeof bot_token === "string") bot = bot_token;
          const id = typeof t.team_id === "string" ? t.team_id : undefined;
          if (!id) throw new SignInError("Slack didn't say which workspace this sign-in is for; nothing changed");
          // The workspace a reconnect is for, and no other: a sign-in to another one replaces nothing.
          if (account && id !== account) throw new SignInError(`you signed in to another Slack workspace than ${label(account)}; nothing changed`);
          const prev = ws.get(id);
          await ws.put(id, { ...(prev ? { name: prev.name, domain: prev.domain } : {}), ...t, team_id: id, client_id: client } as Workspace);
          landed = id;
        },
      }).signIn!;
      const started = await flow.start(redirectUri, scopes);
      const url = o.hosted ? o.hosted.authorize(started.url) : started.url;
      const state = new URL(url).searchParams.get("state")!;
      const now = Date.now();
      for (const [k, f] of flows) if (f.expires < now) flows.delete(k);
      flows.set(state, { flow, landed: () => landed, bot: () => bot, client, expires: now + 10 * 60_000 });
      if (target?.client_id) await ws.stage(client);
      return { url };
    },
    async finish(state, code) {
      const f = flows.get(state);
      flows.delete(state);
      if (!f) throw new SignInError("this sign-in link expired or was already used; start again from the board");
      // The new grant is saved: its session is retired before anything else is read with it, so a slow auth.test never leaves the old session answering under the previous token.
      await f.flow.finish(state, code);
      // The hosted grant's bot token is saved (awaited) before this sign-in answers, so Connect never reports done without it.
      if (f.bot()) await o.hosted!.saveBot(f.bot()!);
      const id = f.landed()!;
      if (ws.data().staged?.client_id === f.client) await ws.stage(undefined);
      const fresh = team(id);
      await whoIs(ws.get(id)!.access_token, fetchImpl).then(
        (who) => ws.patch(id, (w) => ({ name: who.name ?? w.name, domain: who.domain ?? w.domain, user_id: w.user_id ?? who.user_id })),
        (err: Error) => o.log.warn({ team: id, err: err.message }, "couldn't read the new Slack workspace's name"),
      );
      fresh.auth.mark("ok");
      await fresh.proxy.signedIn();
      // The public proxy's own session may have been opened from this grant too (it is the primary's): it is reopened as well.
      o.sessionChanged?.();
      o.log.info({ team: id }, "Slack workspace connected");
    },
  };

  /** The bot's workspace bound (relay's POST /internal/primary): when that moves the primary, the public proxy's session (which listed tools through the old sign-in) is retired, so Test connection opens one from the new credentials. An empty team clears the bot flag and moves nothing. */
  const bindPrimary = async (bound: string): Promise<boolean> => {
    const was = ws.primary();
    const ok = await ws.bind(bound);
    if (ok && was !== ws.primary()) o.sessionChanged?.();
    return ok;
  };

  const auth: Auth = {
    headers: () => (primaryAuth() ?? { headers: () => Promise.reject(new AuthError("Slack isn't connected yet (Connect on the board)")) }).headers(),
    refresh: async () => primaryAuth()?.refresh(),
    status: (): AuthStatus => primaryAuth()?.status() ?? { state: "missing", since },
    mark: (state, detail) => primaryAuth()?.mark(state, detail),
    refused: async () => (await primaryAuth()?.refused?.()) ?? true,
    signedIn: () => ws.teams().length > 0,
    signIn,
    async disconnect(account) {
      // No account: the kernel's revoke-all (an offboarding or the platform's reset). Every workspace's token is revoked, the bot's
      // saved token with them, and the store ends empty, so nothing of the owner's sign-in outlives the instance.
      if (!account) {
        const teams = ws.teams();
        for (const id of teams) {
          const token = ws.get(id)?.access_token;
          await ws.remove(id);
          void live.get(id)?.proxy.signedIn();
          live.delete(id);
          if (token) await fetchImpl("https://slack.com/api/auth.revoke", { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
        }
        await (o.hosted?.saveBot("") ?? Promise.resolve()).catch(() => undefined);
        o.sessionChanged?.();
        o.log.info({ teams: teams.length }, "every Slack workspace disconnected");
        return;
      }
      if (!ws.get(account)) throw new SignInError("say which connected Slack workspace to disconnect");
      const primary = ws.primary();
      if (account === primary && ws.data().bot === account) throw new SignInError(`${label(account)} is where Aiden's bot lives; it stays connected while the bot does`);
      if (account === primary && ws.teams().length > 1) throw new SignInError(`${label(account)} is the primary workspace; disconnect the others first`);
      const token = ws.get(account)!.access_token;
      await ws.remove(account);
      void live.get(account)?.proxy.signedIn();
      live.delete(account);
      await fetchImpl("https://slack.com/api/auth.revoke", { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      o.sessionChanged?.();
      o.log.info({ team: account }, "Slack workspace disconnected");
    },
  };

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
        // The app this workspace signs in with: its redirect list is the one that decides how Connect returns for it,
        // so the board keeps the redirect it landed with per app, not per sign-in.
        ...(w.client_id ? { client_id: w.client_id } : {}),
        ...(id === primary && ws.data().bot === id ? { note: "Aiden's bot lives here" } : {}),
        disconnect: !pinned,
      };
    });
    const into = primary ? ` Or ask them to share the channels you need into ${label(primary)} with Slack Connect: Aiden already reads those.` : "";
    // The app an untargeted Connect uses: the configured one, or the primary's grant where none is configured (adopted sign-in).
    const connecting = o.clientId() || (primary ? ws.get(primary)!.client_id : "");
    return { accounts, ...(ws.data().staged ? { staged: { client_id: ws.data().staged!.client_id } } : {}), ...(connecting ? { client_id: connecting } : {}), blocked: `This workspace's admins approve apps. Ask them to approve it, then press Connect again.${into}` };
  }

  function failure(id: string, err: unknown): CallToolResult {
    const state = team(id).auth.status().state;
    if (state === "expired" || (err instanceof AuthError && state !== "ok")) return needsOwner({ cause: state === "expired" ? "expired" : "not_connected", account: id, detail: `Slack's sign-in to ${label(id)} stopped working: the owner reconnects that workspace on the board.` });
    return refusal(`Slack (${label(id)}) error: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
  }

  /** Whether this workspace's own session advertises `name` (on the read endpoint: as a read): asked of the session the call will use, so a healthy workspace's search is never refused because another's sign-in failed. Undefined when the session couldn't list its tools (callers answer "unknown", a retry). */
  async function advertises(id: string, name: string, readOnly: boolean): Promise<boolean | undefined> {
    const t = team(id);
    // ignore: a failed read reads as none
    const list = await t.proxy.list().catch(() => undefined);
    if (!list) return undefined;
    const tool = list.find((x: Tool) => x.name === name);
    if (!tool) return false;
    if (standIns.get(id)?.has(name)) return false;
    return !readOnly || (o.reads.includes(name) && tool.annotations?.readOnlyHint === true);
  }

  async function one(id: string, name: string, args: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult> {
    // A write this workspace's session doesn't list is a tool Slack withholds from the sign-in's scopes: answer with the scope the owner adds (needs.ts), never "Slack doesn't offer"; a tool with no mapped scope gets a refusal naming the missing capability. Reads are the kernel's to check; a session that couldn't list tools is asked upstream.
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

  async function fanOut(name: string, args: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult> {
    let cursors: Record<string, string> | undefined;
    if (typeof args.cursor === "string" && args.cursor.startsWith(CURSOR)) {
      try { cursors = JSON.parse(Buffer.from(args.cursor.slice(CURSOR.length), "base64url").toString("utf8")) as Record<string, string>; } catch { return refusal("That cursor isn't one this search gave."); }
    }
    const ids = cursors ? Object.keys(cursors).filter((t) => ws.get(t)) : ws.teams();
    // The page each workspace was reading is kept in the merged cursor, so a failed page is retried as itself, not dropped.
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
      if (r.isError) {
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

  async function call(name: string, raw: Record<string, unknown>, readOnly: boolean): Promise<CallToolResult> {
    const { workspace, ...args } = raw;
    if (workspace !== undefined && (typeof workspace !== "string" || !workspace)) return refusal("`workspace` is a Slack team id (results name it).");
    if (!workspace && FAN_OUT.has(name) && (ws.teams().length > 1 || (typeof args.cursor === "string" && args.cursor.startsWith(CURSOR)))) return fanOut(name, args, readOnly);
    const id = (workspace as string | undefined) ?? ws.primary();
    if (!id) return needsOwner({ cause: "not_connected", detail: "Slack isn't connected: the owner signs in from the board." });
    if (!ws.get(id)) return refusal(`No connected Slack workspace is ${id}. Connected: ${ws.teams().map((t) => `${label(t)} (${t})`).join(", ")}.`);
    // A write filed for review is replayed with its original arguments, and the default workspace can change before approval: every write names its workspace here, so the approved write lands where the owner saw it.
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

  const tools = (list: Tool[]): Tool[] => list.map((t) => ({ ...t, inputSchema: { ...t.inputSchema, properties: { ...(t.inputSchema.properties ?? {}), workspace: WORKSPACE_ARG } } }));

  /** The `connected` hook both proxies use: the session's list gains the declared writes it doesn't serve. There is nothing to commit: the hook edits the list `open()` keeps. */
  const connected: NonNullable<Hooks["connected"]> = async (_client, list) => void addDeclaredWrites(list);

  async function describe() {
    for (const id of ws.teams()) {
      const w = ws.get(id)!;
      if (w.name && w.domain && w.user_id) continue;
      try {
        const who = await whoIs((await team(id).auth.headers()).authorization!.replace(/^Bearer /, ""), fetchImpl);
        await ws.patch(id, (now) => ({ name: now.name ?? who.name, domain: now.domain ?? who.domain, user_id: now.user_id ?? who.user_id }));
      } catch (err) {
        o.log.warn({ team: id, err: (err as Error).message }, "couldn't read a Slack workspace's name and address");
      }
    }
  }

  return { file: ws, team, auth, status, call, tools, connected, label, describe, bindPrimary, advertises };
}
