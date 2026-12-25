// The page side of a sign-in: a stored login typed into the login page (only on its own address), and the check that a page is
// the login page again. login.ts holds the rungs that call it; the kernel's sign-in job and the box's rungs share it.
import type { Locator, Page as PwPage } from "playwright-core";
import { ready, routeOf } from "./browser.ts";
import type { SessionMeta } from "./login.ts";

export class LoginError extends Error {}
export const fail = (why: string): never => { throw new LoginError(why); };

export async function signedOut(page: PwPage, meta: SessionMeta): Promise<boolean> {
  // The relay answers a dead session with a 401 document.
  if (meta.rung === "aidenhq") return new URL(page.url()).origin === meta.origin && (await page.evaluate(() => { const nav = performance.getEntriesByType("navigation")[0]; return nav && "responseStatus" in nav ? nav.responseStatus : 0; }).catch(() => 0)) === 401;
  const shows = async (sel: string) => (await page.locator(sel).filter({ visible: true }).count().catch(() => 0)) > 0;
  const u = new URL(page.url()), password = await shows("input[type=password]");
  // On the login page's path with a sign-in field (username-first pages show no password yet); a SPA signing in without leaving the path shows neither.
  if (u.origin === meta.origin && pathOf(u) === meta.loginPath) return password || (await shows(USER));
  return password && (await page.title().catch(() => "")) === meta.loginTitle;
}
export const pathOf = (u: URL) => routeOf(new URL(u.origin + u.pathname + u.hash)).replace(/\?.*$/, "");
export const pathOfUrl = (url: string) => pathOf(new URL(url));

export const USER = "input[autocomplete=username], input[autocomplete=email], input[type=email], input[name*=user i], input[name*=email i], input[name*=login i], input[id*=user i], input[id*=email i]";
export const CODE = "input[autocomplete=one-time-code], input[name*=otp i], input[name*=totp i], input[name*=code i], input[id*=code i], input[inputmode=numeric]";
export const visible = async (page: PwPage, sel: string) => { const l = page.locator(sel).filter({ visible: true }); return (await l.count()) ? l.first() : null; };

/** A value reaches a field only when the field's document is `own`: the value is inserted in that document after asserting the
 * field holds focus there, then read back and required to be there and focused. A null handle means the field went away. */
async function typeInto(field: Locator, value: string, own: string) {
  const h = await field.elementHandle();
  if (!h) return null;
  const at = await h.evaluate(() => location.origin);
  if (at !== own) fail(`the sign-in page left ${own} for ${at}: the login is filled only on its own address`);
  const landed = await h.evaluate((el, [origin, text]) => {
    const f = el as HTMLInputElement | HTMLTextAreaElement; // as: DOM narrowing of an element its selector names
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
export async function signIn(page: PwPage, url: string, user: string, password: string, code: (() => string) | undefined, leaked?: () => string) {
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
    const hits = [...((p as HTMLInputElement).form?.elements ?? [])].filter((e) => e !== p && e.matches(codeSel) && !e.matches(userSel) && !e.hasAttribute("data-ui-review-user") && (e as HTMLInputElement).type !== "password" && e.checkVisibility({ visibilityProperty: true })); // as: DOM narrowing of an element its selector names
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
