// `ui-review login`: the rungs that sign a run in (the page-side typing and the session check are signin.ts).
//   supplied --app <app> --out state.json   the owner's stored login for the app's own pass (design job tool `login`): the kernel
//                                           signs in with it in a job of its own (`login job`) and hands back only the session
//   form --url <login url> --user <u> --password-file <f> [--totp-file <f>] --out state.json
//   aidenhq --app <app> --out state.json   an AidenHQ app's read-only member session (job tool `app-session`): a cookie the
//                                           kernel's relay checks, reviewed at http://<app>.app-session.localhost:<box port>
//   job [--in input.json] [--result result.json]   the kernel's sign-in job: the entry from its input file, the storage state
//                                           and login page to its result file; no box runs it
// Each box rung writes Playwright storage state (0600) and state.meta.json (SessionMeta, no secret) and prints only `signed in (<rung>) at <login path>`. Login material is read only by this process and never printed, logged or written beyond the state and password file; a failed login says a fixed reason, never a browser error (its call log may quote what was typed).
import { isRecord } from "./text.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Page as PwPage } from "playwright-core";
import { boxOp, BoxOpError, gatewayUrl } from "./box.ts";
import { APP_SESSION_HOST, launch, ready } from "./browser.ts";
import type { Mode, StorageState } from "./guard.ts";
import { fail, LoginError, signIn } from "./signin.ts";
import { totp } from "./totp.ts";

type Rung = "supplied" | "form" | "aidenhq";
/** What a rung is asked, and what a session keeps to sign in again (never a secret: the password stays in its file). */
type Args = { app?: string; url?: string; user?: string; passwordFile?: string; totpFile?: string };
export type SessionMeta = { rung: Rung; loginPath: string; loginTitle: string; origin: string } & Args;

const metaFile = (state: string) => state.replace(/\.json$/, "") + ".meta.json";

export function readSession(file: string): { state: StorageState; meta: SessionMeta } {
  // as: the files `ui-review login` wrote
  try { return { state: JSON.parse(readFileSync(file, "utf8")) as StorageState, meta: JSON.parse(readFileSync(metaFile(file), "utf8")) as SessionMeta }; }
  catch { return fail(`no session at ${file} (run ui-review login first)`); }
}

type Login = Omit<SessionMeta, "rung" | keyof Args>;

/** A fresh Chrome context (from `initial`), `fn` on its page, and the context's storage state after. `guarded`: a stored login is typed, so the browser's guard holds every target to `loginCheck` (guard.ts). */
async function signedIn(fn: (page: PwPage, leaked: () => string) => Promise<Login>, rung: Rung, mode: Mode = "any", initial?: StorageState, guarded?: { own: string; password: string }): Promise<{ state: StorageState; login: Login }> {
  const b = await launch({ mode, login: guarded });
  try {
    const ctx = await b.browser.newContext({ viewport: { width: 1512, height: 900 }, serviceWorkers: "block", ...(initial ? { storageState: initial } : {}) });
    const page = await ctx.newPage();
    let login: Login;
    try { login = await fn(page, b.guard.leaked); } catch (e) { throw e instanceof LoginError ? e : new LoginError(`the ${rung} sign-in failed in the browser`); }
    const state: StorageState = await ctx.storageState();
    return { state, login };
  } finally { await b.close(); }
}

function save(out: string, state: StorageState, login: Login, rung: Rung, args?: Args): SessionMeta {
  writeFileSync(out, JSON.stringify(state), { mode: 0o600 });
  const meta: SessionMeta = { rung, ...login, ...args };
  writeFileSync(metaFile(out), JSON.stringify(meta, null, 2));
  return meta;
}

async function withPage(out: string, fn: (page: PwPage) => Promise<Login>, rung: Rung, args?: Args, mode: Mode = "any", initial?: StorageState) {
  const { state, login } = await signedIn(fn, rung, mode, initial);
  return save(out, state, login, rung, args);
}

const readSecret = (f: string) => { try { return readFileSync(f, "utf8").trim(); } catch { return fail(`can't read ${f}`); } };

async function formLogin(o: { url: string; user: string; passwordFile: string; totpFile?: string; out: string }) {
  const password = readSecret(o.passwordFile), seed = o.totpFile ? readSecret(o.totpFile) : undefined;
  const args = { url: o.url, user: o.user, passwordFile: resolve(o.passwordFile), ...(o.totpFile ? { totpFile: resolve(o.totpFile) } : {}) };
  return withPage(o.out, (page) => signIn(page, o.url, o.user, password, seed ? () => totp(seed) : undefined), "form", args);
}

async function suppliedLogin(o: { app: string; out: string }) {
  // The kernel signs in itself (a Chrome job, up to three minutes) and answers only the session it got.
  let got: Record<string, unknown>;
  try { got = await boxOp("login", { app: o.app }, 240_000); } catch (e) { return fail(e instanceof BoxOpError ? e.message : "the login tool failed"); }
  const login = got.login as Partial<Login> | undefined, state = got.state as StorageState | undefined; // as: the login tool's answer, checked on the next line
  if (!state || !Array.isArray(state.cookies) || typeof login?.loginPath !== "string" || typeof login.origin !== "string") return fail("the login tool's answer has no session");
  return save(o.out, state, { loginPath: login.loginPath, loginTitle: String(login.loginTitle ?? ""), origin: login.origin }, "supplied", { app: o.app });
}

/** `login job`: the kernel's sign-in job. Its input is one ui_logins entry; its result the session, or a fixed reason. */
async function jobLogin(o: { input: string; result: string }): Promise<number> {
  let answer: unknown;
  try {
    const e: { login_url?: unknown; username?: unknown; password?: unknown; totp_secret?: unknown } = JSON.parse(readFileSync(o.input, "utf8"));
    const { login_url: url, username: user, password } = e;
    if (typeof url !== "string" || typeof user !== "string" || typeof password !== "string") return fail("the login has no URL, user or password");
    const seed = typeof e.totp_secret === "string" && e.totp_secret ? e.totp_secret : undefined;
    const own = (() => { try { return new URL(url).origin; } catch { return fail("the login URL isn't a URL"); } })();
    answer = await signedIn((page, leaked) => signIn(page, url, user, password, seed ? () => totp(seed) : undefined, leaked), "supplied", "any", undefined, { own, password });
  } catch (err) { answer = { error: err instanceof LoginError ? err.message : "the sign-in failed" }; }
  writeFileSync(o.result, JSON.stringify(answer));
  return 0;
}

const APP = /^[a-z][a-z0-9-]{1,30}$/;
/** Where the box's Chrome reaches an AidenHQ app it holds a session for: the box listener's port, at the app's own host. */
const appSessionOrigin = (app: string) => { const u = new URL(gatewayUrl()); return `http://${app}.${APP_SESSION_HOST}${u.port ? `:${u.port}` : ""}`; };

async function aidenhqLogin(o: { app: string; out: string }) {
  if (!APP.test(o.app)) fail("--app is an app name (lowercase letters, digits and -)");
  let got: Record<string, unknown>;
  try { got = await boxOp("app-session", { app: o.app }, 30_000); } catch (e) { return fail(e instanceof BoxOpError ? e.message : "the app-session tool failed"); }
  const c = isRecord(got.cookie) ? got.cookie : undefined;
  if (typeof c?.name !== "string" || typeof c.value !== "string" || typeof c.expires !== "string") return fail("the app-session tool's answer has no session");
  const origin = appSessionOrigin(o.app);
  const initial: StorageState = { cookies: [{ name: c.name, value: c.value, domain: new URL(origin).hostname, path: "/", expires: Math.floor(Date.parse(c.expires) / 1000), httpOnly: true, secure: false, sameSite: "Lax" }], origins: [] };
  return withPage(o.out, async (page) => {
    const res = await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await ready(page);
    if (new URL(page.url()).origin !== origin || res?.status() === 401) fail("the app refused the session");
    if (!res || res.status() >= 400) fail(`the app answered ${res?.status() ?? "nothing"}${res?.status() === 502 ? " (it isn't reachable)" : res?.status() === 404 ? " (it isn't running)" : ""}`);
    // No login page: every page, the root included, is checked for an ended session.
    return { loginPath: "", loginTitle: "", origin };
  }, "aidenhq", { app: o.app }, "read", initial);
}

/** The rung's sign-in from what it was given; undefined when that doesn't name what the rung needs. */
function rungLogin(rung: string | undefined, a: Args, out: string): Promise<SessionMeta> | undefined {
  if (rung === "supplied" && a.app) return suppliedLogin({ app: a.app, out });
  if (rung === "aidenhq" && a.app) return aidenhqLogin({ app: a.app, out });
  if (rung === "form" && a.url && a.user && a.passwordFile) return formLogin({ url: a.url, user: a.user, passwordFile: a.passwordFile, totpFile: a.totpFile, out });
}

/** A session signs in the way it did. */
export async function relogin(file: string): Promise<StorageState> {
  const { meta } = readSession(file);
  const again = rungLogin(meta.rung, meta, file);
  if (!again) return fail(`a ${meta.rung} session can't sign in again`);
  await again;
  const fresh = readSession(file);
  writeFileSync(metaFile(file), JSON.stringify({ ...fresh.meta, rung: meta.rung }, null, 2));
  return fresh.state;
}

const USAGE = "usage: ui-review login supplied --app <app> --out state.json | form --url <u> --user <u> --password-file <f> [--totp-file <f>] --out state.json | aidenhq --app <app> --out state.json | job [--in input.json] [--result result.json]";

export async function loginCommand(argv: string[]): Promise<number> {
  const [rung, ...rest] = argv;
  const { values: v } = parseArgs({ args: rest, options: { app: { type: "string" }, out: { type: "string" }, url: { type: "string" }, user: { type: "string" }, "password-file": { type: "string" }, "totp-file": { type: "string" }, in: { type: "string" }, result: { type: "string" } } });
  if (rung === "job") return jobLogin({ input: v.in ?? "/aidenhq-in/input.json", result: v.result ?? "/aidenhq-out/result.json" });
  const out = v.out ? resolve(v.out) : "";
  if (!out) { console.error(USAGE); return 2; }
  try {
    // The sign-in's folder is made, private: the skill keeps sign-ins in /tmp/signin, off the workspace volume.
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    const run = rungLogin(rung, { app: v.app, url: v.url, user: v.user, passwordFile: v["password-file"], totpFile: v["totp-file"] }, out);
    if (!run) { console.error(USAGE); return 2; }
    const meta = await run;
    console.log(meta.rung === "aidenhq" ? `signed in (aidenhq, read-only): review ${meta.origin}/` : `signed in (${meta.rung}) at ${meta.loginPath}`);
    return 0;
  } catch (e) {
    console.error(`ui-review login ${rung}: ${e instanceof LoginError ? e.message : "failed"}`);
    return 1;
  }
}
