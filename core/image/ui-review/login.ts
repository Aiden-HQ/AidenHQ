// `ui-review login`: the rungs that sign a run in, and the post-page session check.
//   supplied --app <app> --out state.json   the owner's stored login for the app's own pass (design job tool `login`): the kernel
//                                           signs in with it in a job of its own (`login job`) and hands back only the session
//   form --url <login url> --user <u> --password-file <f> [--totp-file <f>] --out state.json
//   signup --url <signup url> --out state.json   signs up as ui-review+<run>@example.test via Mailpit
//   aidenhq --app <app> --out state.json   an AidenHQ app's read-only member session (job tool `app-session`): a cookie the
//                                           kernel's relay checks, reviewed at http://<app>.app-session.localhost:<box port>
//   job [--in input.json] [--result result.json]   the kernel's sign-in job: the entry from its input file, the storage state
//                                           and login page to its result file; no box runs it
// Each box rung writes Playwright storage state (0600) and state.meta.json (SessionMeta, no secret) and prints only `signed in (<rung>) at <login path>`. Login material is read only by this process and never printed, logged or written beyond the state and password file; a failed login says a fixed reason, never a browser error (its call log may quote what was typed).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Locator, Page as PwPage } from "playwright-core";
import { boxOp, BoxOpError, gatewayUrl } from "./box.ts";
import { APP_SESSION_HOST, launch, ready, routeOf } from "./browser.ts";
import type { Mode, StorageState } from "./guard.ts";
import { totp } from "./totp.ts";

type Rung = "supplied" | "form" | "signup" | "aidenhq" | "patch";
export type SessionMeta = {
  rung: Rung; loginPath: string; loginTitle: string; origin: string;
  again?: { rung: "supplied" | "aidenhq"; app: string } | { rung: "form"; url: string; user: string; passwordFile: string; totpFile?: string };
};

const MAILPIT = { smtp: "127.0.0.1:1025", api: "http://127.0.0.1:8025" };

class LoginError extends Error {}
const fail = (why: string): never => { throw new LoginError(why); };
const metaFile = (state: string) => state.replace(/\.json$/, "") + ".meta.json";

export function readSession(file: string): { state: StorageState; meta: SessionMeta } {
  try { return { state: JSON.parse(readFileSync(file, "utf8")) as StorageState, meta: JSON.parse(readFileSync(metaFile(file), "utf8")) as SessionMeta }; }
  catch { return fail(`no session at ${file} (run ui-review login first)`); }
}

export async function signedOut(page: PwPage, meta: SessionMeta): Promise<boolean> {
  if (meta.rung === "aidenhq") return new URL(page.url()).origin === meta.origin && (await page.locator("body").innerText().catch(() => "")).trim() === LISTENER_SIGNED_OUT;
  const shows = async (sel: string) => (await page.locator(sel).filter({ visible: true }).count().catch(() => 0)) > 0;
  const u = new URL(page.url()), password = await shows("input[type=password]");
  // On the login page's path with a sign-in field (username-first pages show no password yet); a SPA signing in without leaving the path shows neither.
  if (u.origin === meta.origin && pathOf(u) === meta.loginPath) return password || (await shows(USER));
  return password && (await page.title().catch(() => "")) === meta.loginTitle;
}
const pathOf = (u: URL) => routeOf(new URL(u.origin + u.pathname + u.hash)).replace(/\?.*$/, "");
export const pathOfUrl = (url: string) => pathOf(new URL(url));

const USER = "input[autocomplete=username], input[autocomplete=email], input[type=email], input[name*=user i], input[name*=email i], input[name*=login i], input[id*=user i], input[id*=email i]";
const CODE = "input[autocomplete=one-time-code], input[name*=otp i], input[name*=totp i], input[name*=code i], input[id*=code i], input[inputmode=numeric]";
const visible = async (page: PwPage, sel: string) => { const l = page.locator(sel).filter({ visible: true }); return (await l.count()) ? l.first() : null; };

/** A value reaches a field only when the field's document is `own`: the value is inserted in that document after asserting the
 * field holds focus there, then read back and required to be there and focused. A null handle means the field went away. */
async function typeInto(field: Locator, value: string, own: string) {
  const h = await field.elementHandle();
  if (!h) return null;
  const at = await h.evaluate(() => location.origin);
  if (at !== own) fail(`the sign-in page left ${own} for ${at}: the login is filled only on its own address`);
  const landed = await h.evaluate((el, [origin, text]) => {
    const f = el as HTMLInputElement | HTMLTextAreaElement;
    if (location.origin !== origin) return `the sign-in page left ${origin} for ${location.origin}: the login is filled only on its own address`;
    const set = Object.getOwnPropertyDescriptor(f instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set;
    if (!set) return "the sign-in field can't take the login";
    // Focus is what Playwright's typing followed: it must land on this document's field, not a frame that took it in the handler.
    f.focus();
    set.call(f, text);
    // The same two events Playwright's fill sends: a form that reads the value on change must still see it.
    f.dispatchEvent(new Event("input", { bubbles: true }));
    f.dispatchEvent(new Event("change", { bubbles: true }));
    // The value went only into this field (the frame's copy stays empty), and the page's handler did not move focus off it.
    return f.value === text && document.activeElement === f ? "" : "the sign-in field lost focus while the login was typed";
  }, [own, value] as const);
  if (landed) fail(landed);
  return h;
}

/** `leaked`: the kernel's sign-in job's guard (guard.ts `loginCheck`), which says when the page tried to send the login away. */
async function signIn(page: PwPage, url: string, user: string, password: string, code: (() => string) | undefined, leaked?: () => string) {
  // The stored login is filled only on the login URL's own origin: a redirect to another host (another IdP, a hijacked link) gets nothing.
  const own = new URL(url).origin;
  const left = (o: string) => fail(`the sign-in page left ${own} for ${o}: the login is filled only on its own address`);
  const onOwn = () => { if (new URL(page.url()).origin !== own) left(new URL(page.url()).origin); };
  // Each fill goes to the one element whose own document was checked, and the value is proven to have landed there: a page
  // that moves focus into a cross-origin frame mid-fill would otherwise receive the typing instead (Playwright resolves focus at
  // each key). The check and the insert are one evaluation in the field's document, so the frame cannot slip in between.
  const fillOwn = async (field: Locator, value: string) => (await typeInto(field, value, own)) ?? fail("the sign-in field went away");
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await ready(page);
  onOwn();
  const login = { loginPath: pathOf(new URL(page.url())), loginTitle: await page.title(), origin: new URL(page.url()).origin };
  const u = (await visible(page, USER)) ?? (await visible(page, "input[type=text]")) ?? fail("no user field on the sign-in page");
  const uh = await fillOwn(u, user);
  await uh.evaluate((e) => e.setAttribute("data-ui-review-user", ""));
  let pw = await visible(page, "input[type=password]");
  if (!pw) { await uh.press("Enter"); await ready(page); onOwn(); pw = (await visible(page, "input[type=password]")) ?? fail("no password field on the sign-in page"); }
  // An error page (401, 403, …) is a refused sign-in, whatever inputs it shows.
  let status = 0;
  page.on("response", (r) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) status = r.status(); });
  const pwh = await fillOwn(pw, password);
  // The one code field in the password's own form is filled before it is sent; a code step shown only after is handled below.
  const together = code && await pwh.evaluate((p, [codeSel, userSel]) => {
    const hits = [...((p as HTMLInputElement).form?.elements ?? [])].filter((e) => e !== p && e.matches(codeSel) && !e.matches(userSel) && !e.hasAttribute("data-ui-review-user") && (e as HTMLInputElement).type !== "password" && e.checkVisibility({ visibilityProperty: true }));
    if (hits.length !== 1) return false;
    hits[0].setAttribute("data-ui-review-code", "");
    return true;
  }, [CODE, USER] as const);
  if (together) await fillOwn(page.locator("[data-ui-review-code]"), code!());
  await pwh.press("Enter");
  // ignore: a page with no load event is read as it is
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await ready(page);
  const c = await visible(page, CODE);
  if (c && !(await visible(page, "input[type=password]"))) {
    if (!code) fail("the sign-in asks for a one-time code and no TOTP seed was given");
    const codeAt = page.url();
    await (await fillOwn(c, code!())).press("Enter");
    // ignore: a page with no load event is read as it is
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await ready(page);
    // Still on the code step's address with its field showing: refused.
    if (page.url() === codeAt && (await visible(page, CODE))) fail("the one-time code was refused (the code step is still showing)");
  }
  if (leaked?.()) fail(`the sign-in page would send the login ${leaked()}: it goes only to its own address, in a form's body`);
  if (status >= 400) fail(`the sign-in was refused (the app answered ${status})`);
  if (await signedOut(page, { rung: "form", ...login })) fail("the sign-in didn't go through (still on the sign-in page)");
  return login;
}

type Login = Omit<SessionMeta, "rung" | "again">;

/** A fresh Chrome context (from `initial`), `fn` on its page, and the context's storage state after. `guarded`: a stored login is typed, so the browser's guard holds every target to `loginCheck` (guard.ts). */
async function signedIn(fn: (page: PwPage, leaked: () => string) => Promise<Login>, rung: Rung, mode: Mode = "any", initial?: StorageState, guarded?: { own: string; password: string }): Promise<{ state: StorageState; login: Login }> {
  const b = await launch({ mode, login: guarded });
  try {
    const ctx = await b.browser.newContext({ viewport: { width: 1512, height: 900 }, serviceWorkers: "block", ...(initial ? { storageState: initial as never } : {}) });
    const page = await ctx.newPage();
    let login: Login;
    try { login = await fn(page, b.guard.leaked); } catch (e) { throw e instanceof LoginError ? e : new LoginError(`the ${rung} sign-in failed in the browser`); }
    return { state: (await ctx.storageState()) as StorageState, login };
  } finally { await b.close(); }
}

function save(out: string, state: StorageState, login: Login, rung: Rung, again?: SessionMeta["again"]): SessionMeta {
  writeFileSync(out, JSON.stringify(state), { mode: 0o600 });
  const meta: SessionMeta = { rung, ...login, ...(again ? { again } : {}) };
  writeFileSync(metaFile(out), JSON.stringify(meta, null, 2));
  return meta;
}

async function withPage(out: string, fn: (page: PwPage) => Promise<Login>, rung: Rung, again?: SessionMeta["again"], mode: Mode = "any", initial?: StorageState) {
  const { state, login } = await signedIn(fn, rung, mode, initial);
  return save(out, state, login, rung, again);
}

const readSecret = (f: string) => { try { return readFileSync(f, "utf8").trim(); } catch { return fail(`can't read ${f}`); } };

async function formLogin(o: { url: string; user: string; passwordFile: string; totpFile?: string; out: string }) {
  const password = readSecret(o.passwordFile), seed = o.totpFile ? readSecret(o.totpFile) : undefined;
  const again = { rung: "form" as const, url: o.url, user: o.user, passwordFile: resolve(o.passwordFile), ...(o.totpFile ? { totpFile: resolve(o.totpFile) } : {}) };
  return withPage(o.out, (page) => signIn(page, o.url, o.user, password, seed ? () => totp(seed) : undefined), "form", again);
}

async function suppliedLogin(o: { app: string; out: string }) {
  // The kernel signs in itself (a Chrome job, up to three minutes) and answers only the session it got.
  let got: Record<string, unknown>;
  try { got = await boxOp("login", { app: o.app }, 240_000); } catch (e) { return fail(e instanceof BoxOpError ? e.message : "the login tool failed"); }
  const login = got.login as Partial<Login> | undefined, state = got.state as StorageState | undefined;
  if (!state || !Array.isArray(state.cookies) || typeof login?.loginPath !== "string" || typeof login.origin !== "string") return fail("the login tool's answer has no session");
  return save(o.out, state, { loginPath: login.loginPath, loginTitle: String(login.loginTitle ?? ""), origin: login.origin }, "supplied", { rung: "supplied", app: o.app });
}

/** `login job`: the kernel's sign-in job. Its input is one ui_logins entry; its result the session, or a fixed reason. */
async function jobLogin(o: { input: string; result: string }): Promise<number> {
  let answer: unknown;
  try {
    const e = JSON.parse(readFileSync(o.input, "utf8")) as { login_url?: unknown; username?: unknown; password?: unknown; totp_secret?: unknown };
    const { login_url: url, username: user, password } = e;
    if (typeof url !== "string" || typeof user !== "string" || typeof password !== "string") return fail("the login has no URL, user or password");
    const seed = typeof e.totp_secret === "string" && e.totp_secret ? e.totp_secret : undefined;
    const own = (() => { try { return new URL(url).origin; } catch { return fail("the login URL isn't a URL"); } })();
    answer = await signedIn((page, leaked) => signIn(page, url, user, password, seed ? () => totp(seed) : undefined, leaked), "supplied", "any", undefined, { own, password });
  } catch (err) { answer = { error: err instanceof LoginError ? err.message : "the sign-in failed" }; }
  writeFileSync(o.result, JSON.stringify(answer));
  return 0;
}

const LISTENER_SIGNED_OUT = "sign in first";
const APP = /^[a-z][a-z0-9-]{1,30}$/;
/** Where the box's Chrome reaches an AidenHQ app it holds a session for: the box listener's port, at the app's own host. */
export const appSessionOrigin = (app: string) => { const u = new URL(gatewayUrl()); return `http://${app}.${APP_SESSION_HOST}${u.port ? `:${u.port}` : ""}`; };

async function aidenhqLogin(o: { app: string; out: string }) {
  if (!APP.test(o.app)) fail("--app is an app name (lowercase letters, digits and -)");
  let got: Record<string, unknown>;
  try { got = await boxOp("app-session", { app: o.app }, 30_000); } catch (e) { return fail(e instanceof BoxOpError ? e.message : "the app-session tool failed"); }
  const c = got.cookie as { name?: unknown; value?: unknown; expires?: unknown } | undefined;
  if (typeof c?.name !== "string" || typeof c.value !== "string" || typeof c.expires !== "string") return fail("the app-session tool's answer has no session");
  const origin = appSessionOrigin(o.app);
  const initial: StorageState = { cookies: [{ name: c.name, value: c.value, domain: new URL(origin).hostname, path: "/", expires: Math.floor(Date.parse(c.expires) / 1000), httpOnly: true, secure: false, sameSite: "Lax" }], origins: [] };
  return withPage(o.out, async (page) => {
    const res = await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await ready(page);
    const text = (await page.locator("body").innerText().catch(() => "")).trim();
    if (new URL(page.url()).origin !== origin || text === LISTENER_SIGNED_OUT) fail("the app refused the session");
    if (!res || res.status() >= 400) fail(`the app answered ${res?.status() ?? "nothing"}${res?.status() === 502 ? " (it isn't reachable)" : res?.status() === 404 ? " (it isn't running)" : ""}`);
    // No login page: every page, the root included, is checked for an ended session.
    return { loginPath: "", loginTitle: "", origin };
  }, "aidenhq", { rung: "aidenhq", app: o.app }, "read", initial);
}

async function mailpit(): Promise<void> {
  const up = () => fetch(`${MAILPIT.api}/api/v1/info`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
  if (await up()) return;
  spawn("mailpit", ["--smtp", MAILPIT.smtp, "--listen", MAILPIT.api.replace("http://", "")], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  for (let i = 0; i < 50; i++) { if (await up()) return; await new Promise((ok) => setTimeout(ok, 200)); }
  fail("Mailpit didn't start");
}

async function mailTo(to: string, ms = 30_000): Promise<string> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const list = (await fetch(`${MAILPIT.api}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`).then((r) => r.json(), () => ({}))) as { messages?: { ID: string }[] };
    const id = list.messages?.[0]?.ID;
    if (id) { const m = (await (await fetch(`${MAILPIT.api}/api/v1/message/${id}`)).json()) as { Text?: string; HTML?: string }; return `${m.Text ?? ""}\n${m.HTML ?? ""}`; }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  return fail("no sign-up mail arrived");
}

const CAPTCHA = "iframe[src*=captcha], [class*=captcha], [id*=captcha], .g-recaptcha, .h-captcha";
const PHONE = "input[type=tel], input[name*=phone i], input[autocomplete=tel]";

async function signupLogin(o: { url: string; out: string }) {
  const run = randomBytes(4).toString("hex"), email = `ui-review+${run}@example.test`, password = `Ui-${randomBytes(12).toString("base64url")}9!`;
  const passwordFile = `${o.out.replace(/\.json$/, "")}.password`;
  await mailpit();
  let signIn2: { loginPath: string; loginTitle: string; origin: string } | undefined;
  const meta = await withPage(o.out, async (page) => {
    await page.goto(o.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await ready(page);
    if ((await page.locator(CAPTCHA).count()) || (await page.locator(PHONE).count())) fail("sign-up needs a CAPTCHA/SMS");
    const e = (await visible(page, "input[type=email]")) ?? (await visible(page, USER)) ?? fail("no email field on the sign-up page");
    await e.fill(email);
    for (const p of await page.locator("input[type=password]").filter({ visible: true }).all()) await p.fill(password);
    for (const n of await page.locator("input[name*=name i]:not([type=email]), input[id*=name i]:not([type=email])").filter({ visible: true }).all()) if (!(await n.inputValue())) await n.fill("UI Review");
    for (const c of await page.locator("input[type=checkbox][required]").filter({ visible: true }).all()) await c.check();
    const signupAt = { path: pathOf(new URL(page.url())), title: await page.title() };
    const submit = await visible(page, "button[type=submit], input[type=submit]");
    if (submit) await submit.click(); else await e.press("Enter");
    // ignore: a page with no load event is read as it is
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await ready(page);
    const mail = await mailTo(email), origin = new URL(o.url).origin;
    const stillThere = async () => pathOf(new URL(page.url())) === signupAt.path && (await page.title()) === signupAt.title;
    const links = [...mail.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0].replace(/&amp;/g, "&"));
    const link = links.find((l) => new URL(l).origin === origin) ?? links[0];
    const code = /\b(\d{6})\b/.exec(mail)?.[1];
    const field = code ? await visible(page, CODE) : null;
    if (field) { await field.fill(code!); await field.press("Enter"); await ready(page); }
    else if (link) { await page.goto(link, { waitUntil: "domcontentloaded", timeout: 20_000 }); await ready(page); }
    else if (code) { const c = (await visible(page, CODE)) ?? fail("the mail has a code but the page has no code field"); await c.fill(code); await c.press("Enter"); await ready(page); }
    else fail("the sign-up mail has no link or code");
    if (await visible(page, "input[type=password]")) signIn2 = await signIn(page, page.url(), email, password, undefined);
    if (await stillThere()) fail("the sign-up didn't go through (still on the sign-up page)");
    return signIn2 ?? { loginPath: signupAt.path, loginTitle: signupAt.title, origin };
  }, "signup");
  writeFileSync(passwordFile, password, { mode: 0o600 });
  if (signIn2) {
    meta.again = { rung: "form", url: `${signIn2.origin}${signIn2.loginPath}`, user: email, passwordFile: resolve(passwordFile) };
    writeFileSync(metaFile(o.out), JSON.stringify(meta, null, 2));
  }
  return meta;
}

export async function relogin(file: string): Promise<StorageState> {
  const { meta } = readSession(file), a = meta.again;
  if (!a) return fail(`a ${meta.rung} session can't sign in again`);
  if (a.rung === "form") await formLogin({ url: a.url, user: a.user, passwordFile: a.passwordFile, totpFile: a.totpFile, out: file });
  else if (a.rung === "supplied") await suppliedLogin({ app: a.app, out: file });
  else await aidenhqLogin({ app: a.app, out: file });
  const fresh = readSession(file);
  writeFileSync(metaFile(file), JSON.stringify({ ...fresh.meta, rung: meta.rung }, null, 2));
  return fresh.state;
}

const USAGE = "usage: ui-review login supplied --app <app> --out state.json | form --url <u> --user <u> --password-file <f> [--totp-file <f>] --out state.json | signup --url <u> --out state.json | aidenhq --app <app> --out state.json | job [--in input.json] [--result result.json]";

export async function loginCommand(argv: string[]): Promise<number> {
  const [rung, ...rest] = argv;
  const { values: v } = parseArgs({ args: rest, options: { app: { type: "string" }, out: { type: "string" }, url: { type: "string" }, user: { type: "string" }, "password-file": { type: "string" }, "totp-file": { type: "string" }, in: { type: "string" }, result: { type: "string" } } });
  if (rung === "job") return jobLogin({ input: v.in ?? "/aidenhq-in/input.json", result: v.result ?? "/aidenhq-out/result.json" });
  const out = v.out ? resolve(v.out) : "";
  if (!out) { console.error(USAGE); return 2; }
  try {
    // The sign-in's folder is made, private: the skill keeps sign-ins in /tmp/signin, off the workspace volume.
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    let meta: SessionMeta;
    if (rung === "supplied" && v.app) meta = await suppliedLogin({ app: v.app, out });
    else if (rung === "form" && v.url && v.user && v["password-file"]) meta = await formLogin({ url: v.url, user: v.user, passwordFile: v["password-file"], totpFile: v["totp-file"], out });
    else if (rung === "signup" && v.url) meta = await signupLogin({ url: v.url, out });
    else if (rung === "aidenhq" && v.app) meta = await aidenhqLogin({ app: v.app, out });
    else { console.error(USAGE); return 2; }
    console.log(meta.rung === "aidenhq" ? `signed in (aidenhq, read-only): review ${meta.origin}/` : `signed in (${meta.rung}) at ${meta.loginPath}`);
    return 0;
  } catch (e) {
    console.error(`ui-review login ${rung}: ${e instanceof LoginError ? e.message : "failed"}`);
    return 1;
  }
}
