// Sign in with Claude on the model step (/setup/model): the owner's own Claude login, made by the unmodified `claude`
// binary in the claude box. begin starts the box (the launcher's POST /claude/start) and runs `claude auth login --claudeai`
// there; its sign-in address goes to the board, and the code claude.ai shows after sign-in comes back to finish, which hands
// it to that same process. Claude Code then keeps the login in the box's own folder: nothing here reads, copies or stores it.
// finish checks `claude auth status` and one real call, and records only the account's address (claude_account), which is
// what "signed in" means to the kernel (the adapter's unready, signedIn below).
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { AdapterDeps } from "../../../kernel/src/gateway/providers.ts";
import type { ProviderError } from "../../../kernel/sdk/src/provider.ts";
import { CLAUDE_BOX, createRunner, MANAGE_URL, PICKS, startClaudeBox } from "./adapter.ts";

/**
 * The model step's sign-in (task 0.7: kernel/src/gateway/providers.ts Signin, SigninResult and SigninDeps, which the kernel
 * passes in with this provider's adapter's `probe`). Kept here in that shape until lane 0's copy is on this branch.
 */
type SigninResult = { ok: true; account?: string } | { ok: false; why: string; retry?: true; link?: { label: string; href: string } };
export interface Signin {
  id: string; label: string; blurb: string;
  privacy?: { text: string; links: { label: string; href: string }[] };
  begin(account: string, origin: string): Promise<{ url: string; paste: "address" | "code" | "key" | null }>;
  finish(account: string, pasted: string): Promise<SigninResult>;
  signedIn(): boolean;
}

/** The vault entry naming the signed-in account (its email): never a token. */
export const ACCOUNT = "claude_account";
const PENDING_MS = 600_000;
const SEAT = "This Claude account's seat doesn't include Claude Code. On a Team or Enterprise plan, ask your admin for a seat with Claude Code, or choose another provider.";

/** A terminal's text without its escapes (claude prints the address as an OSC 8 link). */
const plain = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
/** The refusal, not the prompt echo or the last line claude happened to print. */
const said = (out: string) => {
  const lines = plain(out).replace(/Paste code here if prompted >/g, " ").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const line = [...lines].reverse().find((l) => /(couldn'?t|can'?t|cannot|unable|wasn'?t accepted|not accepted|invalid|expired|denied|refused|error|failed)/i.test(l)) ?? lines[lines.length - 1] ?? "";
  return line.slice(0, 300);
};

export function createSignin(deps: AdapterDeps & { probe?(): Promise<true | ProviderError> }, o: { startBox?: () => Promise<void>; urlWaitMs?: number; exitWaitMs?: number } = {}): Signin {
  // The adapter's own probe when the kernel passes it (its warm slot fills), else one of our own.
  const probe = deps.probe ?? (() => createRunner(deps).probe(PICKS.default.model));
  type Pending = { child: ChildProcessWithoutNullStreams; out: string; at: number; exited: boolean; code: number | null; finish?: Promise<SigninResult> };
  const pending = new Map<string, Pending>();
  /** The claude box up, through the launcher (only the kernel's key opens it). */
  const startBox = o.startBox ?? (() => startClaudeBox(deps));
  const exited = (p: { child: ChildProcessWithoutNullStreams; exited: boolean }, ms: number) =>
    p.exited ? Promise.resolve() : new Promise<void>((ok) => { p.child.once("exit", () => ok()); setTimeout(ok, ms).unref(); });
  /** A short claude command in the box → its stdout. */
  const command = (argv: string[]) => new Promise<{ code: number | null; out: string }>((ok) => {
    const c = deps.boxSpawn(CLAUDE_BOX, argv);
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { out += d; });
    c.on("error", () => ok({ code: 1, out }));
    c.on("close", (code) => ok({ code, out }));
    c.stdin.end();
  });
  return {
    id: "claude",
    label: "Claude",
    blurb: "Sign in with your Claude plan (Pro, Max, or a Team or Enterprise seat with Claude Code). Claude Code runs on your server with your own login.",
    privacy: {
      text: "With Claude, your agents' prompts, code, tool results and screenshots go to Anthropic under your Claude plan's consumer terms (no zero data retention). While \"Help improve Claude\" is on, Anthropic may train on them and keep them for up to five years; we recommend turning it off.",
      links: [{ label: "Claude privacy controls (Help improve Claude)", href: "https://claude.ai/settings/data-privacy-controls" }],
    },
    async begin(account) {
      await startBox();
      pending.get(account)?.child.kill("SIGKILL");
      pending.delete(account);
      const child = deps.boxSpawn(CLAUDE_BOX, ["claude", "auth", "login", "--claudeai"]);
      const p = { child, out: "", at: deps.now(), exited: false, code: null as number | null };
      pending.set(account, p);
      child.stdin.on("error", () => {});
      child.stdout.on("data", (d) => { p.out += d; });
      child.stderr.on("data", (d) => { p.out += d; });
      child.on("error", () => { p.exited = true; });
      child.on("exit", (code) => { p.exited = true; p.code = code; });
      // A login nobody finishes ends with its 10 minutes.
      setTimeout(() => { if (pending.get(account) === p) { child.kill("SIGKILL"); pending.delete(account); } }, PENDING_MS).unref();
      const deadline = deps.now() + (o.urlWaitMs ?? 30_000);
      for (;;) {
        const url = /https:\/\/[^\s\x07\x1b]+/.exec(plain(p.out))?.[0];
        if (url) return { url, paste: "code" };
        if (p.exited || deps.now() > deadline) {
          child.kill("SIGKILL");
          pending.delete(account);
          throw new Error(`claude didn't give a sign-in address: ${plain(p.out).trim().slice(-300) || "no output"}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async finish(account, pasted) {
      // Nothing pasted: check the login the box already holds (a reconnect after a lost sign-in or a plan limit).
      if (!pasted.trim()) { await startBox(); return verify(); }
      const p = pending.get(account);
      // A few hundred characters, but never the opening URL at the refusal's expense: keep the reason when it falls past the cut.
      const output = (q?: Pending) => {
        const raw = plain(q?.out ?? "");
        const text = raw.replace(/Paste code here if prompted >/g, " ").replace(/\s+/g, " ").trim();
        if (!text) return "no output";
        if (text.length <= 300) return text;
        const reason = said(raw);
        const room = 299 - reason.length;
        return reason && room > 1 ? `${text.slice(0, room)}…${reason}` : `…${text.slice(-299)}`;
      };
      const refused = (q: Pending): SigninResult => {
        const why = said(q.out) || "no answer";
        deps.log(`claude: sign-in refused: ${output(q)}`);
        return { ok: false, why: `${why.replace(/[.\s]+$/, "")}. Start again with Connect Claude.` };
      };
      const ended = (q?: Pending): SigninResult => {
        deps.log(`claude: sign-in ended: ${output(q)}`);
        return { ok: false, why: "That sign-in has ended. Start again with Connect Claude." };
      };
      if (!p || deps.now() - p.at > PENDING_MS) {
        p?.child.kill("SIGKILL");
        pending.delete(account);
        return ended(p);
      }
      // A paste already with the process: the same answer, not a second write to its stdin.
      if (p.finish) return p.finish;
      // A refused process keeps its output until the account starts again, so a second paste shows the refusal, not "ended".
      if (p.exited) {
        if (p.code !== 0) return refused(p);
        pending.delete(account);
        return verify();
      }
      const code = pasted.trim();
      if (!/^[A-Za-z0-9_.~#-]{8,2048}$/.test(code)) return { ok: false, why: "That doesn't look like the code claude.ai showed after you signed in. Copy it with its button and paste it whole." };
      p.finish = (async () => {
        try {
          p.child.stdin.end(`${code}\n`);
          await exited(p, o.exitWaitMs ?? 90_000);
          if (!p.exited) { p.child.kill("SIGKILL"); p.exited = true; }
          if (p.code !== 0) return refused(p);
          if (pending.get(account) === p) pending.delete(account);
          return await verify();
        } finally {
          p.finish = undefined;
        }
      })();
      return p.finish;
    },
    signedIn: () => Boolean(deps.secret(ACCOUNT)),
  };
  /** `claude auth status` and one real call; then the account's address is recorded. */
  async function verify(): Promise<SigninResult> {
    const st = await command(["claude", "auth", "status", "--json"]);
    let s: { loggedIn?: boolean; authMethod?: string; email?: string; subscriptionType?: string } = {};
    try { s = JSON.parse(st.out.slice(st.out.indexOf("{"))); } catch {}
    if (!s.loggedIn) return { ok: false, why: "Claude isn't signed in on this server. Sign in with Connect Claude." };
    if (s.authMethod !== "claude.ai") return { ok: false, why: "Claude signed in, but not with a Claude plan. Start again and choose your Claude account." };
    const r = await probe();
    if (r !== true) {
      if (/team|enterprise/i.test(s.subscriptionType ?? "") && ["auth", "ineligible", "unsupported"].includes(r.kind)) return { ok: false, why: SEAT };
      if (r.kind === "quota") return { ok: false, why: "Your Claude plan's usage limit is reached. Check again once it resets.", retry: true, link: { label: "Manage usage", href: MANAGE_URL } };
      return { ok: false, why: `Claude is signed in, but a test call failed: ${r.message}`, ...(r.kind === "unavailable" ? { retry: true as const } : {}) };
    }
    const who = String(s.email ?? "").slice(0, 200) || "claude";
    deps.saveSecret(ACCOUNT, who);
    return { ok: true, account: who };
  }
}
