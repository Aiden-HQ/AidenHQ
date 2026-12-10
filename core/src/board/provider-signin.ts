// Plan sign-in for the model providers (ChatGPT through Codex's device-code flow, Claude through `claude auth login` in the
// claude box), over phase 2's ports. A new login is checked with a real call before it replaces the saved one, and every
// outcome is a `reportStatus` on the provider's connection, so the Settings screen and the banner read one record.
import { z } from "zod";
import { type ClaudeRun, LOGIN_CODE } from "../../launcher/protocol.ts";
import { errText, type Refusal, refuse, type WorkspaceId } from "../kinds/index.ts";
import {
  CHATGPT_CLIENT_ID,
  CHATGPT_TOKENS,
  ChatgptTokenSet,
  chatgptTokenSet,
  chatgptUsable,
  createChatGPT,
  createClaude,
  readChatgptTokens,
  type BoxProcess,
  type ModelErrorKind,
  type Provider,
  type ProviderId,
  type SaveSecretPort,
} from "../models/index.ts";
import type { Store } from "../store/index.ts";
import { reportStatus, type StatusReport } from "../modhost/index.ts";
import type { ProviderSignin } from "./connections.ts";
import type { ConnectionTested, ConnectStarted } from "./contract.ts";

const ISSUER = "https://auth.openai.com";
const DEVICE_MS = 15 * 60_000;
const CLAUDE_ACCOUNT = "claude_account";
const PENDING_MS = 600_000;
const DEVICE_HELP = "Turn on device code sign-in in ChatGPT's settings (Settings → Security); on a Business workspace, ask an admin to grant Workspace permissions.";
const SEAT = "This Claude account's seat doesn't include Claude Code. On a Team or Enterprise plan, ask your admin for a seat with Claude Code, or choose another provider.";

type Connected = { state: "connected"; account: string };

type ProviderSigninDeps = {
  store: Store;
  /** The vault: `chatgpt_tokens` (the plan login) and `claude_account` (only the account's address). */
  credentials: SaveSecretPort;
  now(): number;
  log(msg: string, fields?: Record<string, unknown>): void;
  fetch?: typeof fetch;
  issuer?: string;
  apiBase?: string;
  /** The claude box: `spawn` starts one run in it (the launcher starts the box itself). */
  claude?: { spawn(run: ClaudeRun): BoxProcess; urlWaitMs?: number; exitWaitMs?: number; commandMs?: number; changed?(): void };
  /** The providers that take a pasted key (`Provider.key`): the vault secret it lives in and its live check. */
  keys?: Partial<Record<ProviderId, { secret: string; check(key: string): Promise<true | { kind: ModelErrorKind; message: string }> }>>;
};

const Usercode = z.looseObject({ user_code: z.string().optional(), usercode: z.string().optional(), device_auth_id: z.string().optional(), interval: z.union([z.string(), z.number()]).optional() });
const Approved = z.looseObject({ authorization_code: z.string(), code_verifier: z.string() });
const plain = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// The sign-in address `claude auth login` prints, whole (a space after it) and on Anthropic's own hosts.
const LOGIN_URL = /https:\/\/[^\s\x07\x1b"]+(?=\s)/g;
const loginUrl = (out: string) =>
  [...out.matchAll(LOGIN_URL)].map((m) => m[0]).find((u) => {
    const x = URL.parse(u);
    return x !== null && !x.port && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(x.hostname) && x.pathname.endsWith("/oauth/authorize");
  });
// What the CLI said about a refused code, as a fixed reason: its own words could carry the code back.
const loginRefusal = (out: string) =>
  /expired/i.test(out) ? "That sign-in expired" : /invalid|not accepted|wasn'?t accepted/i.test(out) ? "Claude didn't accept that code" : "Claude didn't finish the sign-in";
const OUT_MAX = 64 * 1024;
const keep = (have: string, more: Buffer) => (have.length < OUT_MAX ? have + more.subarray(0, OUT_MAX - have.length).toString() : have);

/** A real call on the provider: its model list loaded and one short answer streamed to the end. */
async function probe(p: Provider, model: string): Promise<true | { kind: ModelErrorKind; message: string }> {
  // A dropped connection or a timed-out stream is a passing failure of the check, never an error of the request.
  let res: Response;
  let text: string;
  try {
    res = await p.send({ model, input: [{ role: "user", content: [{ type: "input_text", text: "Reply with: ok" }] }], stream: true }, { signal: AbortSignal.timeout(90_000), affinity: "signin" });
    text = await res.text();
  } catch (e) {
    return { kind: "transient", message: `the test call didn't finish (${errText(e)})` };
  }
  if (!res.ok) {
    const c = p.classify(res.status, text);
    return { kind: c.kind, message: c.message };
  }
  return /response\.completed/.test(text) ? true : { kind: "transient", message: "the test call didn't finish" };
}

/** A pasted key's live check: the provider built around the candidate key alone answers one real call. */
export const keyCheck = (make: (key: string) => Provider) => (key: string) => {
  const p = make(key);
  return probe(p, p.picks().default.model);
};

export function providerSignin(d: ProviderSigninDeps): ProviderSignin {
  const issuer = d.issuer ?? ISSUER;
  const f = d.fetch ?? fetch;
  const report = (ws: WorkspaceId, id: string, s: StatusReport) => d.store.tx((tx) => reportStatus(tx, ws, id, { ...s, at: new Date(d.now()) }));

  // --- ChatGPT: Codex's device-code flow ---
  const pending = new Map<WorkspaceId, { id: string; code: string; interval: number; next: number; expiresAt: number }>();
  const post = (path: string, body: Record<string, string>, form = false) =>
    f(`${issuer}${path}`, {
      method: "POST",
      headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json", accept: "application/json" },
      body: form ? new URLSearchParams(body) : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  // Moves on with each sign-in that reached its check, so only the newest one saves.
  let generation = 0;

  // A login that lists the account's models and answers a test call. A new login is checked in memory and saved only then;
  // the saved one is checked through the vault, so a refresh it runs is saved where every caller reads it.
  async function chatgptCheck(ws: WorkspaceId, fresh: ChatgptTokenSet | undefined, current: () => boolean): Promise<Connected | Refusal> {
    let held = fresh;
    const store: SaveSecretPort = held
      ? { secret: (n) => (n === CHATGPT_TOKENS ? JSON.stringify(held) : d.credentials.secret(n)), saveSecret: async (n, v) => { if (n === CHATGPT_TOKENS) held = ChatgptTokenSet.parse(JSON.parse(v)); else await d.credentials.saveSecret(n, v); } }
      : d.credentials;
    const p = createChatGPT({ store, log: d.log, now: d.now, ...(d.fetch ? { fetch: d.fetch } : {}), ...(d.issuer ? { issuer: d.issuer } : {}), ...(d.apiBase ? { apiBase: d.apiBase } : {}) });
    const ids = await p.prices().catch((e: unknown) => e);
    if (!Array.isArray(ids) || !ids.length) {
      const why = ids instanceof Error ? ids.message : "its model list came back empty";
      // A saved login whose refresh ended is signed out, not failing.
      const ended = !fresh && !chatgptUsable(readChatgptTokens(d.credentials));
      return failed(ws, fresh, ended ? "auth" : "transient", ended ? "The ChatGPT sign-in ended: sign in again." : `ChatGPT signed in, but ${why}. This plan may not include Codex: check it in ChatGPT, then start again.`);
    }
    const r = await probe(p, p.picks().default.model);
    if (r !== true) return failed(ws, fresh, r.kind, r.kind === "quota" ? "Your ChatGPT plan's Codex limit is reached. Try again once it resets." : `ChatGPT signed in but didn't answer a test call: ${r.message}`);
    const t = held ?? readChatgptTokens(d.credentials);
    if (!t) return refuse("signin_failed", "Sign in to ChatGPT again.");
    if (fresh) {
      if (!current()) return refuse("signin_failed", "A newer sign-in started meanwhile: finish that one.");
      // Only now: the saved login stays until this one works.
      await d.credentials.saveSecret(CHATGPT_TOKENS, JSON.stringify(t));
      d.log("chatgpt signed in", { plan: t.plan ?? "unknown" });
    }
    const account = t.email ?? t.account_id;
    await report(ws, "chatgpt", { status: "connected", account });
    return { state: "connected", account };
  }
  // A saved login that fails reports the connection; a new one that fails leaves the saved login and its status alone.
  async function failed(ws: WorkspaceId, fresh: ChatgptTokenSet | undefined, kind: ModelErrorKind, why: string): Promise<Refusal> {
    if (!fresh) await report(ws, "chatgpt", kind === "auth" ? { status: "needs_connect" } : { status: "problem", problem: why });
    return refuse("signin_failed", why);
  }

  async function chatgptConnect(ws: WorkspaceId): Promise<z.infer<typeof ConnectStarted> | Refusal> {
    const r = await post("/api/accounts/deviceauth/usercode", { client_id: CHATGPT_CLIENT_ID }).catch((e: unknown) => e);
    if (!(r instanceof Response)) return refuse("unreachable", `OpenAI couldn't be reached (${r instanceof Error ? r.message : "no answer"}). Try again.`);
    if (r.status === 404) return refuse("device_off", `Device code sign-in is off for ChatGPT. ${DEVICE_HELP}`);
    if (r.status === 429) return refuse("rate_limited", "OpenAI is rate-limiting sign-ins. Try again in a minute.");
    const j = Usercode.safeParse(await r.json().catch(() => ({})));
    const code = j.success ? (j.data.user_code ?? j.data.usercode ?? "") : "";
    const id = j.success ? (j.data.device_auth_id ?? "") : "";
    if (!r.ok || !code || !id) return refuse("signin_failed", `OpenAI answered ${r.status}. Try again.`);
    const every = Number.parseInt(String(j.success ? (j.data.interval ?? "5") : "5"), 10);
    // At least 3 s between polls, as Hermes does.
    const interval = Math.max(3, Number.isFinite(every) ? every : 5) * 1000;
    const expiresAt = d.now() + DEVICE_MS;
    pending.set(ws, { id, code, interval, next: 0, expiresAt });
    return { device: { code, verifyUrl: `${issuer}/codex/device`, expiresAt } };
  }

  async function chatgptTest(ws: WorkspaceId): Promise<z.infer<typeof ConnectionTested> | Refusal> {
    const p = pending.get(ws);
    if (!p) {
      // A saved login that was revoked or removed reads as signed out.
      if (!chatgptUsable(readChatgptTokens(d.credentials))) {
        await report(ws, "chatgpt", { status: "needs_connect" });
        return refuse("not_connected", "Sign in to ChatGPT first.");
      }
      const r = await chatgptCheck(ws, undefined, () => true);
      return "kind" in r ? r : { state: "connected", account: r.account };
    }
    if (d.now() > p.expiresAt) {
      pending.delete(ws);
      return refuse("signin_failed", "The code expired before it was approved. Start again for a new one.");
    }
    // The vendor's interval, however often the page asks.
    if (d.now() < p.next) return { state: "pending" };
    p.next = d.now() + p.interval;
    const r = await post("/api/accounts/deviceauth/token", { device_auth_id: p.id, user_code: p.code }).catch(() => undefined);
    // Not approved yet, or a passing fault.
    if (!r || r.status === 403 || r.status === 404 || r.status === 429 || r.status >= 500) {
      await r?.body?.cancel().catch(() => undefined);
      return { state: "pending" };
    }
    if (!r.ok) {
      // Only this attempt's own: a newer start's pending entry is not ended by an old poll's answer.
      if (pending.get(ws) === p) pending.delete(ws);
      return refuse("signin_failed", `OpenAI refused the sign-in (${r.status}). Device code sign-in may be off for your account. ${DEVICE_HELP}`);
    }
    const c = Approved.safeParse(await r.json().catch(() => ({})));
    // A newer start replaced this one while its answer was in flight.
    if (pending.get(ws) !== p) return refuse("signin_failed", "A newer sign-in replaced this one.");
    pending.delete(ws);
    const gen = ++generation;
    if (!c.success) return refuse("signin_failed", "OpenAI's answer was incomplete. Start again.");
    const x = await post("/oauth/token", { grant_type: "authorization_code", code: c.data.authorization_code, redirect_uri: `${issuer}/deviceauth/callback`, client_id: CHATGPT_CLIENT_ID, code_verifier: c.data.code_verifier }, true).catch(() => undefined);
    const t = x?.ok ? chatgptTokenSet(await x.json().catch(() => ({})), d.now()) : undefined;
    if (!t) return refuse("signin_failed", x ? `OpenAI didn't accept the sign-in (${x.status}). Start again.` : "OpenAI couldn't be reached. Start again.");
    const out = await chatgptCheck(ws, t, () => generation === gen && !pending.has(ws));
    return "kind" in out ? out : { state: "connected", account: out.account };
  }

  // --- Claude: the unmodified `claude` binary logs in inside the box; only the account's address is kept here ---
  type Login = { child: BoxProcess; out: string; at: number; started?: number; exited: boolean; code: number | null; finish?: Promise<Connected | Refusal> };
  const logins = new Map<WorkspaceId, Login>();
  const box = () => d.claude;
  // A status or logout: bounded, so a launcher that never answers ends it instead of holding the Board's request.
  const command = (run: ClaudeRun) =>
    new Promise<{ code: number | null; out: string; stdout: string }>((ok) => {
      const c = box()?.spawn(run);
      if (!c) return ok({ code: 1, out: "", stdout: "" });
      let out = "", stdout = "";
      const t = setTimeout(() => c.kill("SIGKILL"), box()?.commandMs ?? 150_000);
      c.stdout.on("data", (x: Buffer) => { out = keep(out, x); stdout = keep(stdout, x); });
      c.stderr.on("data", (x: Buffer) => { out = keep(out, x); });
      c.on("error", () => (clearTimeout(t), ok({ code: 1, out, stdout })));
      c.on("close", (code) => (clearTimeout(t), ok({ code, out, stdout })));
      c.stdin.end();
    });

  // Moves on with each Claude connect and disconnect, so a check that started before it never saves the login back.
  let claudeGeneration = 0;
  async function claudeConnect(ws: WorkspaceId): Promise<z.infer<typeof ConnectStarted> | Refusal> {
    const b = box();
    if (!b) return refuse("not_wired", "the Claude box isn't available on this install");
    const prior = logins.get(ws);
    prior?.child.kill("SIGKILL");
    logins.delete(ws);
    // A check still running reads the login this one replaces: it never saves it.
    claudeGeneration++;
    const child = b.spawn({ op: "login" });
    const p: Login = { child, out: "", at: d.now(), exited: false, code: null };
    logins.set(ws, p);
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (x: Buffer) => { p.out = keep(p.out, x); });
    child.stderr.on("data", (x: Buffer) => { p.out = keep(p.out, x); });
    child.on("error", () => { p.exited = true; });
    child.on("exit", (code) => { p.exited = true; p.code = code; });
    child.on("spawn", () => { p.started = d.now(); });
    // A login nobody finishes ends with its 10 minutes.
    setTimeout(() => { if (logins.get(ws) === p) { child.kill("SIGKILL"); logins.delete(ws); } }, PENDING_MS).unref();
    // The address comes within its wait of the run starting. The box may first start on a computer image it pulls: that
    // gets most of the Connect route's 250 s, and a pull still going after it is there for the next Connect.
    const urlWait = b.urlWaitMs ?? 30_000;
    const startBy = d.now() + 200_000;
    for (;;) {
      const deadline = p.started === undefined ? startBy : p.started + urlWait;
      const url = loginUrl(plain(p.out));
      if (url) return { url, paste: "code" };
      if (p.exited || d.now() > deadline) {
        child.kill("SIGKILL");
        // A newer Connect may hold the slot by now: only this attempt's own entry goes.
        if (logins.get(ws) === p) logins.delete(ws);
        return refuse("signin_failed", "Claude didn't give a sign-in address. Try Connect Claude again.");
      }
      await sleep(50);
    }
  }

  // The box's login, its plan, and one real call; the account's address is all that is kept.
  async function claudeVerify(ws: WorkspaceId): Promise<Connected | Refusal> {
    const gen = claudeGeneration;
    const signedOut = refuse("signin_failed", "Claude was signed out meanwhile. Sign in with Connect Claude.");
    const b = box();
    if (!b) return refuse("not_wired", "the Claude box isn't available on this install");
    const st = await command({ op: "status" });
    const j = z.looseObject({ loggedIn: z.boolean().optional(), authMethod: z.string().optional(), email: z.string().optional(), subscriptionType: z.string().optional() }).safeParse(
      (() => {
        try {
          return JSON.parse(st.stdout.slice(st.stdout.indexOf("{")));
        } catch {
          return undefined;
        }
      })(),
    );
    // No answer from the box (the launcher or Docker down) says nothing about the login: the connection keeps its state.
    if (!j.success) return refuse("signin_failed", "Claude's sign-in couldn't be checked on this server just now. Try again in a minute.");
    const s = j.data;
    // What the box holds is the login: none, or one that isn't a plan's, reads as signed out.
    if (!s.loggedIn || s.authMethod !== "claude.ai") {
      await report(ws, "claude", { status: "needs_connect" });
      return refuse("signin_failed", s.loggedIn ? "Claude signed in, but not with a Claude plan. Start again and choose your Claude account." : "Claude isn't signed in on this server. Sign in with Connect Claude.");
    }
    const p = createClaude({ spawn: b.spawn, log: d.log, now: d.now });
    const r = await probe(p, "sonnet").finally(() => p.close?.());
    if (gen !== claudeGeneration) return signedOut;
    if (r !== true) {
      const why = /team|enterprise/i.test(s.subscriptionType ?? "") && r.kind === "auth" ? SEAT : r.kind === "quota" ? "Your Claude plan's usage limit is reached. Check again once it resets." : `Claude is signed in, but a test call failed: ${r.message}`;
      await report(ws, "claude", r.kind === "auth" ? { status: "needs_connect" } : { status: "problem", problem: why });
      return refuse("signin_failed", why);
    }
    const who = (s.email ?? "").slice(0, 200) || "claude";
    await d.credentials.saveSecret(CLAUDE_ACCOUNT, who);
    b.changed?.();
    await report(ws, "claude", { status: "connected", account: who });
    return { state: "connected", account: who };
  }

  async function claudeTest(ws: WorkspaceId, pasted: string): Promise<z.infer<typeof ConnectionTested> | Refusal> {
    const b = box();
    if (!b) return refuse("not_wired", "the Claude box isn't available on this install");
    const done = (r: Connected | Refusal) => ("kind" in r ? r : { state: "connected" as const, account: r.account });
    // Nothing pasted: check the login the box already holds (a reconnect after a lost sign-in or a plan limit).
    if (!pasted.trim()) return done(await claudeVerify(ws));
    const p = logins.get(ws);
    const ended = refuse("signin_failed", "That sign-in has ended. Start again with Connect Claude.");
    if (!p || d.now() - p.at > PENDING_MS) {
      p?.child.kill("SIGKILL");
      logins.delete(ws);
      return ended;
    }
    // A paste already with the process: the same answer, not a second write to its stdin.
    if (p.finish) return done(await p.finish);
    const refused = (q: Login) => {
      const why = loginRefusal(plain(q.out));
      d.log("claude: sign-in refused", { why });
      return refuse("signin_failed", `${why}. Start again with Connect Claude.`);
    };
    if (p.exited) {
      if (p.code !== 0) return refused(p);
      logins.delete(ws);
      return done(await claudeVerify(ws));
    }
    const code = pasted.trim();
    if (!LOGIN_CODE.test(code)) return refuse("signin_failed", "That doesn't look like the code claude.ai showed after you signed in. Copy it with its button and paste it whole.");
    p.finish = (async () => {
      try {
        p.child.stdin.end(`${code}\n`);
        if (!p.exited) await new Promise<void>((ok) => { p.child.once("exit", () => ok()); setTimeout(ok, b.exitWaitMs ?? 90_000).unref(); });
        if (!p.exited) { p.child.kill("SIGKILL"); p.exited = true; }
        if (p.code !== 0) return refused(p);
        if (logins.get(ws) === p) logins.delete(ws);
        // The box holds the new login now: a check begun before it never saves the old one, and the warm process goes.
        claudeGeneration++;
        b.changed?.();
        return await claudeVerify(ws);
      } finally {
        delete p.finish;
      }
    })();
    return done(await p.finish);
  }

  // A pasted key's check: connected, signed out when the provider refuses the key, otherwise failing with its words.
  async function keyTest(ws: WorkspaceId, id: ProviderId): Promise<z.infer<typeof ConnectionTested> | Refusal> {
    const k = d.keys?.[id];
    if (!k) return refuse("not_wired", `${id}'s check isn't available on this install`);
    const tested = d.credentials.secret(k.secret) ?? "";
    const r = await k.check(tested);
    // A key saved while this check ran is that save's to report: the older key's answer never overwrites it.
    const current = (d.credentials.secret(k.secret) ?? "") === tested;
    if (r === true) {
      if (current) await report(ws, id, { status: "connected" });
      return { state: "connected" };
    }
    if (current) await report(ws, id, r.kind === "auth" ? { status: "needs_connect" } : { status: "problem", problem: r.message });
    return refuse("signin_failed", r.message);
  }

  // A new key is checked on its own before it is saved, so no call ever runs on an unchecked key. A key the provider
  // refuses is never kept, and a working key stays until its replacement works; a key that fails for another reason (no
  // credit) is kept, so the next check needs no paste. Saves of one provider's key run one at a time.
  const keySaves = new Map<ProviderId, Promise<unknown>>();
  function setKey(ws: WorkspaceId, id: ProviderId, key: string): Promise<z.infer<typeof ConnectionTested> | Refusal> {
    const run = (keySaves.get(id) ?? Promise.resolve()).then(() => saveKey(ws, id, key));
    keySaves.set(id, run.catch(() => undefined));
    return run;
  }
  async function saveKey(ws: WorkspaceId, id: ProviderId, key: string): Promise<z.infer<typeof ConnectionTested> | Refusal> {
    const k = d.keys?.[id];
    if (!k) return refuse("no_key", `${id} takes no pasted key`);
    const { rows } = await d.store.pool.query("select status from core.connections where workspace_id = $1 and name = $2", [ws, id]);
    const working = rows[0]?.status === "connected" && Boolean(d.credentials.secret(k.secret));
    const r = await k.check(key);
    if (r === true) {
      await d.credentials.saveSecret(k.secret, key);
      await report(ws, id, { status: "connected" });
      return { state: "connected" };
    }
    // `key_rejected`: the key itself is wrong, so nothing is kept. A transient failure below is kept as `problem`.
    if (r.kind === "auth") return refuse("key_rejected", "The provider didn't accept that key. Check it and paste it again.");
    if (working) return refuse("signin_failed", `That key didn't work, so the current one stays: ${r.message}`);
    await d.credentials.saveSecret(k.secret, key);
    await report(ws, id, { status: "problem", problem: r.message });
    return refuse("signin_failed", r.message);
  }

  return {
    connect: (ws, id) => (id === "chatgpt" ? chatgptConnect(ws) : claudeConnect(ws)),
    test: (ws, id, code) => (id === "chatgpt" ? chatgptTest(ws) : id === "claude" ? claudeTest(ws, code ?? "") : keyTest(ws, id)),
    setKey,
    async disconnect(ws, id) {
      if (id === "chatgpt") {
        pending.delete(ws);
        // A check of an approved sign-in still in flight can no longer save it.
        generation++;
        await d.credentials.saveSecret(CHATGPT_TOKENS, "");
      } else {
        const b = box();
        if (!b) return refuse("not_wired", "the Claude box isn't available on this install");
        claudeGeneration++;
        logins.get(ws)?.child.kill("SIGKILL");
        logins.delete(ws);
        // The plan login lives in the box: it is forgotten here only once the box has let it go.
        const out = await command({ op: "logout" });
        // A check that started while the logout ran read the login it removed: it can't save it back either.
        claudeGeneration++;
        if (out.code !== 0) return refuse("signout_failed", "Claude didn't sign out on this server. Try again.");
        await d.credentials.saveSecret(CLAUDE_ACCOUNT, "");
        b.changed?.();
      }
      await report(ws, id, { status: "needs_connect", account: null, forget: true });
      return { ok: true };
    },
  };
}
