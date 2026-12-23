// Claude's plan sign-in: the unmodified `claude` binary logs in inside the box; only the account's address is kept here.
import { createHash } from "node:crypto";
import { z } from "zod";
import { type ClaudeRun, LOGIN_CODE } from "../../../launcher/protocol.ts";
import { refuse, type Refusal, type WorkspaceId } from "../../kinds/index.ts";
import { probe, reportCheck, type Connected, type ConnectStart, type ProviderSigninDeps, type Tested } from "../check.ts";
import { createClaude, type BoxProcess } from "./claude.ts";

const CLAUDE_ACCOUNT = "claude_account";
/** The Claude account signed in on this server, as a digest of the address its sign-in was checked with; '' when none is known. */
export const claudeAccount = (vault: { get(name: string): string | undefined }): string => {
  const who = vault.get(CLAUDE_ACCOUNT);
  return who ? createHash("sha256").update(who).digest("hex").slice(0, 12) : "";
};
const PENDING_MS = 600_000;
const SEAT = "This Claude account's seat doesn't include Claude Code. On a Team or Enterprise plan, ask your admin for a seat with Claude Code, or choose another provider.";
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

export function claudeSignin(d: ProviderSigninDeps) {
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
  async function claudeConnect(ws: WorkspaceId): Promise<ConnectStart | Refusal> {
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
      await d.report(ws, "claude", { status: "needs_connect" });
      return refuse("signin_failed", s.loggedIn ? "Claude signed in, but not with a Claude plan. Start again and choose your Claude account." : "Claude isn't signed in on this server. Sign in with Connect Claude.");
    }
    const p = createClaude({ spawn: b.spawn, log: d.log, now: d.now });
    const r = await probe(p, "sonnet").finally(() => p.close?.());
    if (gen !== claudeGeneration) return signedOut;
    if (r !== true) {
      const why = /team|enterprise/i.test(s.subscriptionType ?? "") && r.kind === "auth" ? SEAT : r.kind === "quota" ? "Your Claude plan's usage limit is reached. Check again once it resets." : `Claude is signed in, but a test call failed: ${r.message}`;
      await reportCheck(d, ws, "claude", { kind: r.kind, message: why });
      return refuse("signin_failed", why);
    }
    const who = (s.email ?? "").slice(0, 200) || "claude";
    await d.credentials.saveSecret(CLAUDE_ACCOUNT, who);
    b.changed?.();
    await reportCheck(d, ws, "claude", { account: who });
    return { state: "connected", account: who };
  }

  async function claudeTest(ws: WorkspaceId, pasted: string): Promise<Tested | Refusal> {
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

  return {
    connect: claudeConnect,
    test: claudeTest,
    /** Refused when the box didn't let the login go; the account is forgotten here only once it has. */
    async disconnect(ws: WorkspaceId): Promise<Refusal | undefined> {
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
      return undefined;
    },
  };
}
