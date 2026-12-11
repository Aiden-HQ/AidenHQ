// The route check: clicks under the live-app guard's --mode (guard.ts), signed in with --session (login.ts), 1512px light, at most 300 s, 4 contexts; a hash router's "#/a" is a route; every check opens its page afresh.
// Checks: the header brand goes home; every link to another route renders on click, after Back/Forward and on reload (never not-found, empty or a page error); a link to the current page must visibly act; every visible control (one per kind and label, not selected/current/pressed) should visibly act (a no-change click is re-clicked once after a fresh load, then listed, never blocking), never submit/delete/send/pay.
// The app's not-found view is fingerprinted first (at a path, a hash route and under each section; kept only when it differs from home and the section's page).
// Writes report.json (version-2 Report: findings in `blocking` and `bugs`, no-change controls in `candidates`) and report.md; exits 1 on blocking findings.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Page as PwPage } from "playwright-core";
import { launch, ready, routeOf, workerContext, type PageUi } from "./browser.ts";
import { modeOf, pageOf, RISKY_LABEL } from "./guard.ts";
import { readSession } from "./login.ts";
import { signedOut } from "./signin.ts";
import { pageList } from "./pages.ts";
import { baselineFound, findingsSections, readReport, splitPreexisting } from "./report.ts";
import { HELPERS, type R, type Snap, type View } from "./route-helpers.ts";
import type { Bug, Report } from "./types.ts";

const WIDTH = 1512, HEIGHT = 900, WORKERS = 4, BUDGET_MS = 300_000, CHECK_MS = 45_000, LINK_KINDS = 60;
const MISSING = "ui-review-missing";
const DEAD = "clicking it changes nothing, even on a second click after a fresh load: same address, same page, same focus, nothing opens, no request";
// A link whose URL changes while its fresh-opened target is the same page is an alias or a fallback from an unknown route: one to look at, never blocking.
const SAME = "clicking it changes the URL but the same page shows, also when the new URL is opened afresh: an alias of this page, or a route the app doesn't know";
const LOOK = new Set([DEAD, SAME]);

type Check = { from: string; what: string; to?: string; problems: string[]; skipped?: string };

/** How alike two pages' text is (shared words over all words, 0..1): live clocks and counts don't make two views differ. */
export function alike(a: string, b: string): number {
  const words = (t: string) => new Set(t.toLowerCase().replace(/\d+/g, "#").split(/[^\p{L}#]+/u).filter(Boolean));
  const A = words(a), B = words(b);
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return A.size + B.size === 0 ? 1 : both / (A.size + B.size - both);
}

type Session = { page: PwPage; errs: string[]; origin: string; blockedAt: number };
async function prep(s: Session) { if (!(await s.page.evaluate(() => "__uiRoutes" in window))) await s.page.evaluate(`(${HELPERS.toString()})(${JSON.stringify(RISKY_LABEL)})`); }
async function openAt(s: Session, base: string, path: string) {
  await s.page.goto("about:blank");
  s.errs.length = 0;
  await s.page.goto(path === "/" ? base : new URL(path, base).href, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await ready(s.page);
}
async function settle(s: Session) { await ready(s.page); }
/** A route (routeOf's path, query, hash route and its query) as its path with the hash route, and the keys of each query. */
function routeParts(route: string): { path: string; keys: string[][] } {
  const h = route.indexOf("#/"), head = h < 0 ? route : route.slice(0, h), hash = h < 0 ? "" : route.slice(h);
  const q = head.indexOf("?"), hq = hash.indexOf("?");
  const keys = (x: string) => [...new Set(new URLSearchParams(x).keys())].sort();
  return { path: (q < 0 ? head : head.slice(0, q)) + (hq < 0 ? hash : hash.slice(0, hq)), keys: [keys(q < 0 ? "" : head.slice(q + 1)), keys(hq < 0 ? "" : hash.slice(hq + 1))] };
}
/** A link's kind: links alike in it go to the same view (one of each is checked). */
export const linkKind = (route: string) => { const p = routeParts(route); return JSON.stringify([p.path, ...p.keys]); };
/** A link reached its target: the same route (query aside), or a route below it. */
export const lands = (reached: string, to: string) => { const r = routeParts(reached).path, t = routeParts(to).path.replace(/\/$/, ""); return r === t || r === `${t}/` || r.startsWith(`${t}/`) || (t === "" && r === "/"); };
const look = async (s: Session) => { await prep(s); return s.page.evaluate(() => (window as unknown as { __uiRoutes: R }).__uiRoutes.view()); };
const snap = async (s: Session) => { await prep(s); return s.page.evaluate(() => (window as unknown as { __uiRoutes: R }).__uiRoutes.snap()); };
const toFoot = (s: Session) => s.page.evaluate(() => { window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }); return Math.round(scrollY); });
const same = (a: Snap, b: Snap, polling: boolean) => a.route === b.route && a.scrollY === b.scrollY && a.focus === b.focus && a.html === b.html && a.live === b.live && (polling || a.reqs === b.reqs);
function guard(s: Session) {
  const u = new URL(s.page.url());
  if (u.origin !== s.origin) throw new Error(`the page left the app for ${u.origin} before the click`);
}
async function click(s: Session, attr: string) {
  guard(s);
  try { await s.page.locator(`[${attr}]`).first().click({ timeout: 2000 }); } catch { await s.page.evaluate((a) => (document.querySelector(`[${a}]`) as HTMLElement | null)?.click(), attr); }
}
const firstLine = (e: unknown) => String((e as Error)?.message ?? e).split("\n")[0].slice(0, 160);

export async function routesCommand(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { out: { type: "string", default: "ui-review-routes" }, map: { type: "string" }, "pages-file": { type: "string" }, paths: { type: "string" }, baseline: { type: "string" }, mode: { type: "string" }, session: { type: "string" } } });
  const base = positionals.find((a) => /^https?:\/\//.test(a));
  if (!base) { console.error("usage: ui-review routes <url> --out <dir> [--map f | --pages-file f | --paths /,/x] [--baseline <dir>] [--mode read|test-write|any] [--session state.json]"); return 2; }
  const mode = modeOf(v.mode, base);
  if (!mode) { console.error("ui-review routes: --mode is read, test-write or any"); return 2; }
  let signedIn: ReturnType<typeof readSession> | null = null;
  try { signedIn = v.session ? readSession(v.session) : null; } catch (e) { console.error(`ui-review: ${(e as Error).message}`); return 2; }
  const out = v.out!;
  mkdirSync(out, { recursive: true });
  let paths: string[];
  try { paths = v.paths ? v.paths.split(",") : (await pageList(base, { featureMap: v.map, pagesFile: v["pages-file"], crawl: true, mode, session: signedIn?.state })).map((p) => p.path); }
  catch (e) { console.error(`ui-review: ${(e as Error).message}`); return 2; }
  const origin = new URL(base).origin;
  if (paths.some((p) => new URL(p, base).origin !== origin)) { console.error("ui-review routes: every path must be on the app under review"); return 2; }
  const t0 = Date.now(), frozenAt = new Date().toISOString();
  const b = await launch({ out, mode, session: signedIn?.state });
  const sessions: Session[] = [];
  // A session's page in its own context; `renew` replaces it (a timed-out check may still click the old one).
  const renew = async (s: Session) => {
    // ignore: closing what is already closed
    await s.page?.context().close().catch(() => {});
    const page = await (await workerContext(b.browser, frozenAt)).newPage();
    await page.setViewportSize({ width: WIDTH, height: HEIGHT });
    await page.emulateMedia({ colorScheme: "light" });
    s.blockedAt = b.blocked().length;
    // The app's own "Failed to fetch" for a guard-refused request is the guard's doing (listed under blocked).
    page.on("pageerror", (e) => { if (!(/Failed to fetch/.test(e.message) && b.blocked().slice(s.blockedAt).some((x) => x.page === pageOf(page.url())))) s.errs.push(String(e.message)); });
    s.page = page;
  };
  const session = async () => {
    const s = { errs: [], origin } as unknown as Session;
    await renew(s);
    sessions.push(s);
    return s;
  };
  const checks: Check[] = [], notes: string[] = [];
  try {
    const main = await session();
    // Not-found fingerprints, taken after the pages are read (a probe view that looks like one is a page).
    const wordsOf = (t: string) => new Set(t.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean));
    const missing: { text: string; only: string[] }[] = [];
    await openAt(main, base, "/");
    const home = await look(main);
    const hashApp = home.route.includes("#/") || paths.some((p) => p.includes("#/"));
    const sections = [...new Set(paths.map((p) => routeOf(new URL(p, base)).replace(/^\/(#\/)?/, "").split(/[/?]/)[0]).filter(Boolean))];
    const pageTexts: { path: string; text: string }[] = [{ path: "/", text: home.text }];
    const fingerprint = async () => {
      const probes = [`/${MISSING}`, `/#/${MISSING}`, ...sections.map((sec) => hashApp ? `/#/${sec}/${MISSING}` : `/${sec}/${MISSING}`)];
      for (const probe of probes) {
        try {
          await openAt(main, base, probe);
          const view = await look(main);
          // Not a not-found view: home again (router ignores the probe), a long page, a page template filled for an unknown id, or the same as a reviewed page (which shows it too).
          const like = pageTexts.map((t) => ({ ...t, a: alike(view.text, t.text) }));
          if (!view.route.endsWith(MISSING) || alike(view.all, home.all) >= 0.8 || view.text.split(" ").length > 60 || like.some((t) => t.a >= 0.5 && t.a < 0.95) || missing.some((m) => alike(m.text, view.text) >= 0.85)) continue;
          for (const t of like) if (t.a >= 0.95) notes.push(`${t.path} shows the app's own not-found view`);
          const elsewhere = wordsOf(like.filter((t) => t.a < 0.95).map((t) => t.text).join(" "));
          missing.push({ text: view.text, only: [...wordsOf(view.text)].filter((w) => !elsewhere.has(w) && !/^(ui|review|missing)$/.test(w)) });
          notes.push(`the app's not-found view, from ${probe}: "${view.text.slice(0, 100)}"`);
        } catch (e) { notes.push(`not-found probe ${probe}: ${firstLine(e)}`); }
      }
    };
    const isNotFound = (text: string) => missing.some((m) => alike(text, m.text) >= 0.85 || (m.only.length >= 2 && m.only.every((w) => wordsOf(text).has(w))));
    const brokenView = async (s: Session) => {
      const v = await look(s);
      if (s.errs.length) return `the page throws: ${s.errs[0].split("\n")[0].slice(0, 160)}`;
      if (v.blank) return "the page is empty";
      if (isNotFound(v.text)) return "it shows the app's own not-found view";
      return null;
    };
    const readState = async (s: Session) => { const first = await snap(s), start = await snap(s); return { start, polling: first.reqs !== start.reqs }; };
    const confirmed = async <T extends { acted?: boolean } | null>(attempt: () => Promise<T>) => { const first = await attempt(); return first && first.acted === false ? attempt() : first; };

    const tasks: { c: Check; run(s: Session): Promise<void> }[] = [];
    const add = (c: Check, run?: (s: Session, c: Check) => Promise<void>) => { checks.push(c); if (run) tasks.push({ c, run: (s) => run(s, c) }); };
    for (const path of paths) add({ from: path, what: "the header brand", problems: [] }, async (s, c) => {
      await openAt(s, base, path);
      await toFoot(s);
      await prep(s);
      const found = await s.page.evaluate((h) => { const a = (window as unknown as { __uiRoutes: R }).__uiRoutes.brand(h); (window as unknown as { __uiRoutes: R }).__uiRoutes.mark("data-ui-review-brand", a); const head = document.querySelector("header, [role=banner], [data-slot=sidebar-header]"); return a ? "ok" : !head ? "none" : head.closest("[inert], [aria-hidden=true]") || document.querySelector("dialog[open], [aria-modal=true]") ? "covered" : "missing"; }, home.route);
      if (found === "covered") { c.skipped = "an open dialog covers the header here"; return; }
      if (found === "none") { c.problems.push(`there is no header brand to click on ${path}`); return; }
      if (found !== "ok") { c.problems.push("its header has no brand link to the home page"); return; }
      // Direct DOM click: a pointer click scrolls the brand into view first, and that scroll would pass for an effect.
      guard(s);
      await s.page.evaluate(() => (document.querySelector("[data-ui-review-brand]") as HTMLElement | null)?.click());
      await settle(s);
      const now = await snap(s), v = await look(s);
      if (now.origin !== new URL(base).origin) c.problems.push(`clicking it leaves the app for ${now.origin}${now.route}`);
      else if (![home.route, "/"].includes(now.route) && alike(v.all, home.all) < 0.8) c.problems.push(`clicking it goes to ${now.route}, not the home page (${home.route})`);
      else if (await s.page.evaluate(() => Math.round(scrollY))) c.problems.push(`clicking it leaves the page scrolled down, not at the top`);
    });
    const kinds = new Set<string>(), controlsSeen = new Set<string>();
    const links: { href: string; to: string; label: string; from: string }[] = [];
    for (const path of paths) {
      try {
        await openAt(main, base, path);
        pageTexts.push({ path, text: (await look(main)).text });
        const here = await main.page.evaluate(() => (window as unknown as { __uiRoutes: R }).__uiRoutes.sameLinks().map((a) => ({ href: a.getAttribute("href")!, to: a.href, label: (window as unknown as { __uiRoutes: R }).__uiRoutes.label(a), hash: new URL(a.href).hash })));
        here.forEach((l, i) => add({ from: path, what: `link "${l.label || l.href}" (to this page)`, problems: [] }, async (s, c) => {
          const r = await confirmed(async () => {
            await openAt(s, base, path);
            const foot = await toFoot(s);
            if (!(foot > 1) && !l.hash) return { skipped: "the page is too short to scroll, so a link to it has nothing to do" } as { skipped: string; acted?: boolean };
            await prep(s);
            if (!(await s.page.evaluate((i) => (window as unknown as { __uiRoutes: R }).__uiRoutes.mark("data-ui-review-same", (window as unknown as { __uiRoutes: R }).__uiRoutes.sameLinks()[i]), i))) return { skipped: "the link wasn't on the page when it was opened again" };
            const { start, polling } = await readState(s);
            s.errs.length = 0;
            guard(s);
            await s.page.evaluate(() => (document.querySelector("[data-ui-review-same]") as HTMLElement | null)?.click());
            await settle(s);
            const after = await snap(s);
            return { acted: after.origin !== start.origin || !same(after, start, polling), left: after.origin !== start.origin ? `${after.origin}${after.route}` : "", bad: await brokenView(s) };
          });
          if ("skipped" in r && r.skipped) c.skipped = r.skipped;
          else if ("left" in r && r.left) c.problems.push(`clicking it leaves the app for ${r.left}`);
          else if ("bad" in r && r.bad) c.problems.push(`clicking it: ${r.bad}`);
          else if (!r.acted) c.problems.push(DEAD);
        }));
        for (const l of (await main.page.evaluate(() => (window as unknown as { __uiRoutes: R }).__uiRoutes.routeLinks())).sort((a, b) => Number(b.nav) - Number(a.nav))) {
          const kind = linkKind(l.to);
          if (kinds.has(kind)) continue;
          if (links.length >= LINK_KINDS) { notes.push(`more kinds of link than the ${LINK_KINDS} checked: check the rest with --paths on their pages`); break; }
          kinds.add(kind); links.push({ ...l, from: path });
        }
        const controls = await main.page.evaluate(() => (window as unknown as { __uiRoutes: R }).__uiRoutes.controls().map((e, i) => ({ i, label: (window as unknown as { __uiRoutes: R }).__uiRoutes.label(e), kind: (window as unknown as { __uiRoutes: R }).__uiRoutes.kindOf(e) })));
        for (const k of controls) {
          if (controlsSeen.has(`${k.kind} ${k.label}`)) continue;
          controlsSeen.add(`${k.kind} ${k.label}`);
          add({ from: path, what: `${k.kind} "${k.label}"`, problems: [] }, async (s, c) => {
            const r = await confirmed(async () => {
              await openAt(s, base, path);
              await prep(s);
              // ignore: a control that can't take focus is still clicked
              const ok = await s.page.evaluate(([i, kind, label]) => { const all = (window as unknown as { __uiRoutes: R }).__uiRoutes.controls(); const e = all.find((x) => (window as unknown as { __uiRoutes: R }).__uiRoutes.kindOf(x) === kind && (window as unknown as { __uiRoutes: R }).__uiRoutes.label(x) === label) ?? all[i]; if (e) { e.scrollIntoView({ block: "center" }); try { (e as HTMLElement).focus({ preventScroll: true }); } catch {} } return (window as unknown as { __uiRoutes: R }).__uiRoutes.mark("data-ui-review-click", e); }, [k.i, k.kind, k.label] as [number, string, string]);
              if (!ok) return null;
              const { start, polling } = await readState(s);
              s.errs.length = 0;
              await click(s, "data-ui-review-click");
              await settle(s);
              return { acted: !same(await snap(s), start, polling), bad: await brokenView(s) };
            });
            if (!r) c.skipped = "the control wasn't on the page when it was opened again";
            else if (r.bad) c.problems.push(`clicking it: ${r.bad}`);
            else if (!r.acted) c.problems.push(DEAD);
          });
        }
      } catch (e) { add({ from: path, what: "its links and controls", problems: [], skipped: `couldn't read them: ${firstLine(e)}` }); }
    }
    for (const l of links) add({ from: l.from, what: `link "${l.label || l.href}" (${l.to})`, to: l.to, problems: [] }, async (s, c) => {
      await openAt(s, base, l.from);
      const start = await look(s);
      if (!(await s.page.evaluate((h) => (window as unknown as { __uiRoutes: R }).__uiRoutes.mark("data-ui-review-link", (([...document.querySelectorAll("a[href]")] as HTMLAnchorElement[]).find((a) => a.getAttribute("href") === h && a.getBoundingClientRect().width > 0))), l.href))) { c.skipped = "the link wasn't on the page when it was opened again"; return; }
      s.errs.length = 0;
      await click(s, "data-ui-review-link");
      await settle(s);
      const clicked = await look(s);
      if (clicked.route === start.route) c.problems.push(`clicking it leaves the URL at ${start.route}`);
      const stays = clicked.route !== start.route && clicked.all === start.all;
      const bad = await brokenView(s);
      if (bad) c.problems.push(`clicking it: ${bad}`);
      // ignore: no history to move through
      await s.page.goBack({ timeout: 10_000 }).catch(() => {});
      await settle(s);
      const back = await look(s);
      if (clicked.route === start.route) { /* a dead link went nowhere: Back and Forward say nothing about it */ }
      else if (back.route !== start.route) c.problems.push(`Back goes to ${back.route}, not ${start.route}`);
      else if (alike(back.all, start.all) < 0.8) c.problems.push(alike(back.all, clicked.all) >= 0.8 ? `Back to ${start.route} changes the address, but the page it left stays on screen` : `Back to ${start.route} doesn't show that page again`);
      // ignore: no history to move through
      await s.page.goForward({ timeout: 10_000 }).catch(() => {});
      await settle(s);
      const fwd = await look(s);
      if (fwd.route !== clicked.route) c.problems.push(`Forward goes to ${fwd.route}, not ${clicked.route}`);
      else if (alike(fwd.all, clicked.all) < 0.8) c.problems.push(`Forward to ${clicked.route} doesn't show that page again`);
      await openAt(s, base, clicked.route);
      const fresh = await look(s);
      if (fresh.status >= 400) c.problems.push(`a reload of ${clicked.route} answers ${fresh.status}`);
      else if (fresh.blank || isNotFound(fresh.text)) c.problems.push(`a reload of ${clicked.route} shows ${fresh.blank ? "an empty page" : "the app's own not-found view"}`);
      else if (s.errs.length) c.problems.push(`a reload of ${clicked.route} throws: ${s.errs[0].split("\n")[0].slice(0, 160)}`);
      else if (!stays && alike(fresh.all, clicked.all) < 0.8) c.problems.push(`a reload of ${clicked.route} shows a different page than the click did`);
      // The click left the page as it was: a broken route if the target opened afresh is another page; else an alias or unknown route.
      if (stays) c.problems.push(alike(fresh.all, start.all) < 0.8 ? `clicking it changes the URL to ${clicked.route} but the page stays the same` : SAME);
      // It must reach the page it names: its own route, one below it (a section opening its first tab), or where opening its
      // address directly lands (a canonical redirect).
      if (clicked.route !== start.route && !lands(clicked.route, l.to)) {
        await openAt(s, base, l.to);
        const direct = await look(s);
        if (direct.route !== clicked.route) c.problems.push(`clicking it opens ${clicked.route}, not ${l.to}`);
      }
    });
    await fingerprint();
    tasks.sort((a, b) => Number(!!b.c.to) - Number(!!a.c.to));
    let next = 0, cut = 0;
    for (let i = 1; i < WORKERS; i++) await session();
    await Promise.all(sessions.map(async (s) => {
      while (next < tasks.length) {
        const t = tasks[next++];
        if (Date.now() - t0 > BUDGET_MS) { t.c.skipped = "not checked: the route check's 300 s ran out"; cut++; continue; }
        let timer: NodeJS.Timeout | undefined;
        // Fresh context per check: stored state (an app's remembered last view) must never show.
        try {
          await renew(s); await Promise.race([t.run(s), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${CHECK_MS / 1000} s`)), CHECK_MS); })]);
          if (signedIn && (await signedOut(s.page, signedIn.meta))) { t.c.problems = []; t.c.skipped = "couldn't check it: the session ended (signed out)"; }
        }
        catch (e) { t.c.skipped = `couldn't check it: ${firstLine(e)}`; await renew(s); }
        finally { clearTimeout(timer); }
      }
    }));
    if (cut) notes.push(`${cut} of ${tasks.length} checks not run: the route check's 300 s ran out`);
    if (!missing.length) notes.push("the app's not-found view wasn't fingerprinted (unknown routes show home or redirect)");
  } finally { await b.close(); }

  // One finding per page and problem, naming every link/control that shows it. No-change clicks and same-page links are heuristics: candidates, never blocking.
  type Hit = { from: string; what: string[]; problem: string };
  const hits = new Map<string, Hit>();
  for (const c of checks) for (const p of c.problems) {
    const h = hits.get(`${c.from}\n${p}`);
    if (h) h.what.push(c.what); else hits.set(`${c.from}\n${p}`, { from: c.from, what: [c.what], problem: p });
  }
  const text = (h: Hit) => `${h.from} ${h.what.join(", ")}: ${h.problem}`;
  const found = [...hits.values()].filter((h) => !LOOK.has(h.problem)), candidates = [...hits.values()].filter((h) => LOOK.has(h.problem)).map(text);
  const { introduced, preexisting } = splitPreexisting(found.map(text), v.baseline ? baselineFound(readReport(v.baseline)) : undefined);
  const bugs: Bug[] = found.filter((h) => introduced.includes(text(h))).map((h): Bug => ({ page: h.from, width: WIDTH, theme: "light", title: `${h.what.join(", ")}: ${h.problem.split(":")[0]}`, evidence: h.problem, captures: [], verified: true, repro: [`open ${h.from}`, `click ${h.what[0]}`] }));
  const done = checks.filter((c) => !c.skipped).length;
  const r: Report = { version: 2, target: base, frozenAt, model: "", coverage: { done, total: checks.length, failed: checks.filter((c) => c.skipped && !c.skipped.startsWith("not checked")).length, deferred: checks.filter((c) => c.skipped?.startsWith("not checked")).length },
    captures: [], improvements: [], motion: [], bugs, notes, cost_usd: 0, blocking: introduced, preexisting, candidates, blocked: b.blocked() };
  writeFileSync(join(out, "report.json"), JSON.stringify(r, null, 2));
  writeFileSync(join(out, "checks.json"), JSON.stringify(checks.filter((c) => !c.skipped).map((c) => ({ page: c.from, what: c.what, ...(c.to ? { to: c.to } : {}) }))));
  const f = findingsSections(r);
  const md = [`# Route check of ${base}`, "", `${checks.length} checks at ${WIDTH}px light, ${Math.round((Date.now() - t0) / 1000)} s`, "",
    ...f.blocking, ...f.preexisting,
    ...(candidates.length ? [`## To look at (${candidates.length}): not blocking`, "", "Controls a click didn't visibly change and links that show the same page; some do act (a copy, a download, a dialog the check can't see, an alias). Look before filing:", "", ...candidates.map((x) => `- ${x}`), ""] : []),
    ...f.notes, ...f.blocked,
    "## Checks (brand, links with Back, Forward and reload, controls)", "", ...checks.map((c) => `- ${c.from} ${c.what}: ${c.skipped ?? (c.problems.join("; ") || (c.to ? "renders" : "acts"))}`), ""];
  writeFileSync(join(out, "report.md"), md.join("\n"));
  console.log(`${join(out, "report.md")}: ${checks.length} checks, ${introduced.length} blocking, ${preexisting.length} already on this base, ${candidates.length} to look at, ${Math.round((Date.now() - t0) / 1000)} s`);
  // Nothing checked (budget spent reading pages, or every check failed) is no pass: the report says why.
  if (checks.length && !done) { console.error(`ui-review routes: none of the ${checks.length} checks ran; see ${join(out, "report.md")}`); return 2; }
  return introduced.length ? 1 : 0;
}
