// Chrome for the engine: one Chrome per run (playwright-core over the image's Chrome) with a CDP port an agent can attach to, guarded (guard.ts) on every target. Also the per-run shared pieces: frozen clock and readiness tracker (init script), readiness wait, politeness throttle.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser, type BrowserContext, type Page as PwPage } from "playwright-core";
import { gatewayUrl } from "./box.ts";
import { type Blocked, type Guard, installGuard, type Mode, modeOf, type StorageState } from "./guard.ts";

export const CHROME = process.env.AGENT_BROWSER_EXECUTABLE_PATH || "/opt/chrome/chrome";
/** An AidenHQ app's read-only session is served at http://<app>.app-session.localhost:<box port>: every Chrome here maps that host to the box listener (the kernel's relay, behind AIDENHQ_GATEWAY_URL). */
export const APP_SESSION_HOST = "app-session.localhost";

/** Where a URL is in the app: path and query, plus the hash for a hash router's route ("#/a/b", trailing slash dropped; "#/" is the root). "#section" is not a route. */
export function routeOf(u: URL | string): string {
  const url = typeof u === "string" ? new URL(u) : u;
  if (!url.hash.startsWith("#/")) return url.pathname + url.search;
  const q = url.hash.indexOf("?"), path = (q < 0 ? url.hash : url.hash.slice(0, q)).replace(/\/+$/, ""), query = q < 0 ? "" : url.hash.slice(q);
  return url.pathname + url.search + (path === "#" && !query ? "" : path + query);
}

const freePort = () => new Promise<number>((ok, no) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }).on("error", no);
});
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

let stopping = false;
type Launched = { cdp: string; port: number; browser: Browser; guard: Guard; blocked(): Blocked[]; close(): Promise<void> };

/** Starts Chrome with a CDP port (to <out>/browser.json) and the guard in `mode` on every target (blocked requests to <out>/blocked.jsonl). `session` is the storage state every context starts with. `politeness` throttles requests to other origins to `rps` per second across all contexts. */
export async function launch(o: { mode: Mode; port?: number; out?: string; politeness?: { origin: string; rps: number }; session?: StorageState | null; login?: { own: string; password: string } }): Promise<Launched> {
  const port = o.port ?? (await freePort());
  const browser = await chromium.launch({
    executablePath: CHROME, headless: true,
    args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--host-resolver-rules=MAP *.${APP_SESSION_HOST} ${new URL(gatewayUrl()).hostname}`, "--disable-dev-shm-usage", "--disable-gpu", "--hide-scrollbars", "--force-color-profile=srgb", "--font-render-hinting=none"],
  });
  let cdp = "";
  for (let i = 0; i < 50 && !cdp; i++) {
    try { cdp = ((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl; } catch { await sleep(100); }
  }
  // ignore: the browser is already lost
  const guard = await installGuard(cdp, o.mode, { log: o.out ? join(o.out, "blocked.jsonl") : undefined, state: o.session, login: o.login, lost: () => { if (stopping) return; console.error("ui-review: the live-app guard lost Chrome; stopping it"); void browser.close().catch(() => {}); } });
  if (o.out) writeFileSync(join(o.out, "browser.json"), JSON.stringify({ cdp, port, mode: o.mode }, null, 2));
  if (o.politeness) {
    const gap = (1000 / o.politeness.rps) * 1.05, { origin } = o.politeness;
    let nextAt = 0;
    const turn = async () => { const now = Date.now(), at = Math.max(now, nextAt); nextAt = at + gap; if (at > now) await sleep(at - now); };
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (opts) => {
      const ctx = await newContext(opts);
      // ignore: the route's page is already closed
      await ctx.route((u) => u.origin !== origin && /^https?:$/.test(u.protocol), async (route) => { await turn(); await route.continue().catch(() => {}); });
      return ctx;
    };
  }
  // ignore: closing what is already closed
  return { cdp, port, browser, guard, blocked: guard.blocked, close: async () => { guard.close(); await browser.close().catch(() => {}); } };
}

/** Init script for every page, before the app's scripts: Date pinned (to the baseline's instant so "2m ago" reads alike in before|after), a fetch/XHR/DOM-change tracker for the readiness wait, buffered LCP and layout shifts. */
/** The in-page helpers the engine's page functions share, written once. `sel` labels an element (`withId`: a `#id` wins); `visible` is the layout rules' notion of shown: a box, not hidden, not in a closed dialog. */
export type PageUi = { routeOf(u: URL | string): string; sel(e: Element, withId?: boolean): string; visible(e: Element): boolean };
const sel = (e: Element, withId = false) => withId && e.id ? "#" + e.id : e.tagName.toLowerCase() + (typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
const visible = (e: Element) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && !e.closest("[hidden],dialog:not([open])"); };
/** Runs before the app's scripts on every page of a context that has `initScript`; a page function reads it as `window.__ui`. */
export const PAGE_PRELUDE = `window.__ui = { routeOf: ${routeOf}, sel: ${sel}, visible: ${visible} };`;

export const initScript = (frozenAt: string) => `${PAGE_PRELUDE}
(() => {
  const T = ${Date.parse(frozenAt)};
  window.Date = new Proxy(Date, { construct: (d, a, nt) => Reflect.construct(d, a.length ? a : [T], nt), apply: (d) => new d(T).toString(), get: (d, k) => k === "now" ? () => T : Reflect.get(d, k) });
  const u = (window.__uiReview = { pending: 0, started: 0, changed: false, lcp: 0, cls: 0 }), end = () => { u.pending--; };
  const f = window.fetch;
  window.fetch = function (...a) { u.pending++; u.started++; return f.apply(this, a).finally(end); };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...a) { u.pending++; u.started++; this.addEventListener("loadend", end, { once: true }); return send.apply(this, a); };
  new MutationObserver(() => { u.changed = true; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) u.lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) u.cls += e.value; }).observe({ type: "layout-shift", buffered: true });
  } catch {}
})();`;

const LOADING = "[aria-busy=true], [data-loading], [class*=skeleton], [role=progressbar]";

/** Readiness, never network idle (polling pages never idle): loaded, fonts in, no fetch/XHR in flight, no visible LOADING indicator, no DOM change or new resource for `quiet` ms; at most `cap` ms. Returns whether it settled and how many indicators remained. */
export async function ready(page: PwPage, cap = 4000, quiet = 200): Promise<{ settled: boolean; loading: number }> {
  const fn = ([cap, quiet, sel]: [number, number, string]) => new Promise<{ settled: boolean; loading: number }>((done) => {
    const w = window as unknown as { __uiReview?: { pending: number; changed: boolean } };
    const t0 = performance.now();
    let seen = -1, calm = t0;
    const busy = () => [...document.querySelectorAll(sel)].filter((e) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && +s.opacity > 0; }).length;
    const tick = () => {
      const now = performance.now(), n = performance.getEntriesByType("resource").length, u = w.__uiReview;
      if (n !== seen || u?.changed || (u?.pending ?? 0) > 0 || document.readyState !== "complete" || document.fonts.status === "loading" || busy()) { seen = n; calm = now; if (u) u.changed = false; }
      if (now - calm >= quiet) done({ settled: true, loading: 0 });
      else if (now - t0 >= cap) done({ settled: false, loading: busy() });
      else setTimeout(tick, 25);
    };
    tick();
  });
  try { return await page.evaluate(fn, [cap, quiet, LOADING] as [number, number, string]); } catch {
    // The document was replaced under the wait (redirect, navigating click): wait for the new one, then once more.
    // ignore: a page with no load event yet is read as it is
    await page.waitForLoadState("domcontentloaded", { timeout: cap }).catch(() => {});
    return page.evaluate(fn, [cap, quiet, LOADING] as [number, number, string]).catch(() => ({ settled: false, loading: 0 }));
  }
}

export async function workerContext(browser: Browser, frozenAt: string): Promise<BrowserContext> {
  const ctx = await browser.newContext({ viewport: { width: 1512, height: 900 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(initScript(frozenAt));
  return ctx;
}

export const heightOf = (w: number) => ({ 360: 780, 390: 844, 768: 1024, 1024: 768, 1280: 800, 1512: 982, 1920: 1080, 2560: 1440 } as Record<number, number>)[w] ?? 900;

/** `ui-review browser start [--url u] [--mode m] [--session state.json] [--out dir] [--record dir]`: a guarded Chrome for an agent to attach to (`agent-browser --cdp <port>`) until SIGTERM/SIGINT. Prints `cdp port <port>`. Mode: --mode, else read (any for a local --url). --record writes each flow's clip (record.ts) plus recordings.json once the browser stops. */
export async function browserCommand(argv: string[]): Promise<number> {
  const { readSession } = await import("./login.ts");
  const [sub, ...rest] = argv;
  if (sub === "flow") {
    const { values: f, positionals: title } = parseArgs({ args: rest, allowPositionals: true, options: { out: { type: "string", default: "ui-review-browser" } } });
    if (!title.length) { console.error('usage: ui-review browser flow [--out dir] "<flow title>"'); return 2; }
    mkdirSync(f.out!, { recursive: true });
    const mark = join(f.out!, "flow.txt");
    writeFileSync(mark, title.join(" "));
    // A recording browser acks the mark (record.ts) before the flow's first step.
    const at = statSync(mark).mtimeMs;
    if (!existsSync(`${mark}.ack`)) return 0;
    for (let i = 0; i < 50; i++) {
      try { if (Number(readFileSync(`${mark}.ack`, "utf8")) >= at) return 0; } catch { return 0; }
      await sleep(100);
    }
    console.error("ui-review: the recorder hasn't taken the mark in 5 s; this flow's clip may start late");
    return 1;
  }
  const { values: v } = parseArgs({ args: rest, options: { url: { type: "string" }, mode: { type: "string" }, session: { type: "string" }, out: { type: "string", default: "ui-review-browser" }, port: { type: "string" }, record: { type: "string" } } });
  const mode = modeOf(v.mode, v.url ?? "http://app.invalid/");
  if (sub !== "start" || !mode) { console.error("usage: ui-review browser start [--url u] [--mode read|test-write|any] [--session state.json] [--out dir] [--record dir]"); return 2; }
  let session: StorageState | null = null;
  try { session = v.session ? readSession(v.session).state : null; } catch (e) { console.error(`ui-review: ${(e as Error).message}`); return 2; }
  mkdirSync(v.out!, { recursive: true });
  const b = await launch({ mode, out: v.out, session, port: v.port ? Number(v.port) : undefined });
  const rec = v.record ? await (await import("./record.ts")).recordPages(b.cdp, v.record, { marks: join(v.out!, "flow.txt") }) : undefined;
  // ignore: a page that doesn't load is shown as it is
  if (v.url) { const ctx = await b.browser.newContext({ viewport: { width: 1512, height: 900 } }); await (await ctx.newPage()).goto(v.url, { waitUntil: "domcontentloaded" }).catch(() => {}); }
  console.log(`cdp port ${b.port}`);
  await new Promise<void>((ok) => { process.once("SIGTERM", ok); process.once("SIGINT", ok); });
  // Clips end (ffmpeg writes each index) before the browser goes; the guard stays on until b.close(). Playwright's SIGTERM handler may take Chrome down meanwhile: that is the stop asked for.
  stopping = true;
  if (rec) { console.log(`${(await rec.stop()).length} recordings in ${v.record}`); }
  await b.close();
  return 0;
}
