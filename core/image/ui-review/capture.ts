// One capture: a page at one width, theme and state, opened afresh (from about:blank so a hash route loads anew), readiness-waited (capped), measured, then shot in viewport steps (main scroller if it scrolls in a container, else the page; at most 6 viewport heights). Rule checks and the motion pass run after the shots so their hovers never show.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { BrowserContext, Page as PwPage, Route } from "playwright-core";
import { heightOf, launch, ready, workerContext } from "./browser.ts";
import { modeOf, pageOf as pageLabel } from "./guard.ts";
import { readSession, relogin } from "./login.ts";
import { pathOfUrl, signedOut } from "./signin.ts";
import { measurePage } from "./measure.ts";
import { measureMotion } from "./motion.ts";
import { pageList } from "./pages.ts";
import { keyOf, openQueue } from "./queue.ts";
import { CHANGED_PCT, CHANGED_PX, readReport, readRun, writeReport } from "./report.ts";
import { rules } from "./rules.ts";
import type { Blocked, Capture, Measures, Page, QueueItem, RuleHit, ShotDiff, State, Theme } from "./types.ts";
import { errText } from "./text.ts";

const MAX_STEPS = 6;
const NOT_MEASURED: Measures = { fonts: [], colours: [], radii: [], shadows: [], spacing: { values: [], offScale: [] }, nearMisses: [], content: { width: 0, viewport: 0 }, ctas: [], contrastFails: 0, signatures: { button: [], card: [], heading: [], input: [] } };

type CaptureOptions = {
  out: string; frozenAt: string;
  slug: string;             
  widest?: boolean;          // the run's widest width: axe, page errors, failed loads
  first?: boolean;           // with widest, the first theme: "One system", "Copy", vitals
  phone?: boolean;           // narrowest width under 600px: the 44px count
  motion?: boolean;         
  /** The motion pass may click (a local throwaway build, mode `any`); elsewhere it only hovers, so a capture never writes to the app. */
  motionClicks?: boolean;
  baseline?: string;         // baseline run folder to diff against
  diffPage?: () => Promise<PwPage>;
  blocked?: () => Blocked[];
};

const shotName = (slug: string, item: QueueItem, step: number) => `${slug}-${item.width}-${item.theme}${item.state === "default" ? "" : `-${item.state}`}${step ? `-s${step + 1}` : ""}.png`;

function urlOf(base: string, path: string, theme: string): string {
  const u = new URL(path === "/" ? base : new URL(path, base).href);
  if (u.searchParams.has("palette")) u.searchParams.set("mode", theme);
  return u.href;
}

const SCROLLER = () => {
  document.querySelectorAll("[data-ui-review-scroller]").forEach((e) => e.removeAttribute("data-ui-review-scroller"));
  let best: Element | null = null, area = 0;
  for (const e of document.body.querySelectorAll("*")) {
    const s = getComputedStyle(e), r = e.getBoundingClientRect();
    if (!/auto|scroll/.test(s.overflowY) || e.scrollHeight <= e.clientHeight + 1 || r.width <= 0 || r.height <= 0 || s.visibility === "hidden") continue;
    if (r.width * r.height > area) { best = e; area = r.width * r.height; }
  }
  if (!best || area < 0.25 * innerWidth * innerHeight) return { height: document.documentElement.scrollHeight, view: innerHeight, inner: false };
  best.setAttribute("data-ui-review-scroller", "");
  return { height: best.scrollHeight, view: best.clientHeight, inner: true };
};
const frames = (page: PwPage) => page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok))));

function stateRoute(item: QueueItem, origin: string) {
  const empty = (v: unknown): unknown => Array.isArray(v) ? [] : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, empty(x)])) : v;
  return async (route: Route) => {
    const req = route.request();
    // ignore: the route's page is already closed
    if (req.method() !== "GET" || !["fetch", "xhr"].includes(req.resourceType()) || new URL(req.url()).origin !== origin) return route.fallback().catch(() => {});
    // ignore: the route's page is already closed
    if (item.state === "error") return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"ui-review: the error state"}' }).catch(() => {});
    // ignore: the route's page is already closed
    if (item.state === "loading") { await new Promise((ok) => setTimeout(ok, 10_000)); return route.continue().catch(() => {}); }
    try {
      const resp = await route.fetch();
      if (!/json/.test(resp.headers()["content-type"] ?? "")) return route.fulfill({ response: resp });
      return route.fulfill({ response: resp, json: empty(await resp.json()) });
    // ignore: the route's page is already closed
    } catch { return route.fallback().catch(() => {}); }
  };
}

const errorsOf = new WeakMap<PwPage, string[]>();
export async function pageOf(ctx: BrowserContext): Promise<PwPage> {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  if (!errorsOf.has(page)) {
    const errs: string[] = [];
    errorsOf.set(page, errs);
    page.on("pageerror", (e) => errs.push(String(e.stack || e.message)));
    page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("ERR_BLOCKED_BY_CLIENT")) errs.push(`console: ${m.text()}`); });
  }
  return page;
}

export async function capture(ctx: BrowserContext, base: string, item: QueueItem, o: CaptureOptions): Promise<Capture> {
  const page = await pageOf(ctx), errs = errorsOf.get(page)!, blocked0 = o.blocked?.().length ?? 0;
  const width = item.width, height = heightOf(width), url = urlOf(base, item.page, item.theme);
  const where = `${item.page}${item.state === "default" ? "" : ` (${item.state})`}`;
  const notes: RuleHit[] = [];
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: item.theme });
  await page.unrouteAll({ behavior: "ignoreErrors" });
  if (item.state !== "default") await page.route("**/*", stateRoute(item, new URL(base).origin));
  await page.goto("about:blank");
  errs.length = 0;
  const doc = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
  if (doc && doc.status() >= 400 && o.widest && item.state === "default") notes.push({ rule: "document-status", blocking: true, text: `${where} ${item.theme}: the page answers ${doc.status()}` });
  let settled: boolean, loading: number;
  if (item.state === "loading") { await page.waitForTimeout(400); settled = false; loading = 0; }
  else {
    ({ settled, loading } = await ready(page));
    if (!settled) notes.push({ rule: "not-settled", blocking: false, text: `${where} ${width}px ${item.theme}: not settled within 4 s${loading ? ` (${loading} loading indicators still showing)` : ""}; captured as it was` });
  }
  let measures: Measures;
  try { measures = await measurePage(page); } catch (e) { measures = NOT_MEASURED; notes.push({ rule: "measures", blocking: false, text: `${where} ${width}px ${item.theme}: not measured: ${errText(e).split("\n")[0]}` }); }

  const shots: string[] = [];
  const sc = await page.evaluate(SCROLLER);
  const shoot = async (step: number, clip?: { x: number; y: number; width: number; height: number }) => {
    const name = shotName(o.slug, item, step), file = join(o.out, name);
    const buf = await page.screenshot({ animations: "disabled", caret: "hide", timeout: 20_000, ...(clip ? { fullPage: true, clip } : {}) });
    writeFileSync(file, buf);
    shots.push(name);
  };
  if (sc.inner) {
    const steps = Math.min(MAX_STEPS, Math.ceil(sc.height / sc.view));
    for (let i = 0; i < steps; i++) {
      if (i) {
        await page.evaluate((top) => { const e = document.querySelector("[data-ui-review-scroller]"); if (e) e.scrollTop = top; }, i * sc.view);
        await frames(page);
        const r = await ready(page, 1000, 100);
        loading = Math.max(loading, r.loading);
      }
      await shoot(i);
    }
    await page.evaluate(() => { const e = document.querySelector("[data-ui-review-scroller]"); if (e) e.scrollTop = 0; });
  } else {
    await shoot(0, { x: 0, y: 0, width, height: Math.min(Math.max(sc.height, height), MAX_STEPS * height) });
  }
  if (loading) notes.push({ rule: "loading-visible", blocking: false, text: `${where} ${width}px ${item.theme}: ${loading} loading indicators were showing when it was shot` });

  const refusedHere = (o.blocked?.() ?? []).slice(blocked0).some((b) => b.page === pageLabel(page.url()));
  const errors = refusedHere ? errs.filter((e) => !/Failed to fetch/.test(e)) : errs;
  const hits = await rules(page, { where, width, theme: item.theme, widest: !!o.widest && item.state === "default", first: !!o.first, phone: !!o.phone, errors });
  // ignore: motion is optional: no measures
  const motion = o.motion && item.state === "default" ? await measureMotion(page, o.motionClicks ? { click: new URL(base).origin } : {}).catch(() => undefined) : undefined;
  const c: Capture = { page: item.page, width, theme: item.theme, state: item.state, url, shots, settled, measures, ...(motion ? { motion } : {}), rules: [...notes, ...hits] };
  if (o.baseline && o.diffPage) c.diffs = await diffShots(await o.diffPage(), o.baseline, o.out, shots);
  return c;
}

/** Each shot against the baseline's same-named shot, in Chrome (a canvas, no image library): share of pixels differing (a channel off by >24/255); for a changed shot (CHANGED_PCT, CHANGED_PX) a red diff picture and a side-by-side before|after (JPEG: a 2560px pair encodes several times faster than PNG). */
async function diffShots(dp: PwPage, baseline: string, out: string, shots: string[]): Promise<ShotDiff[]> {
  const diffs: ShotDiff[] = [];
  for (const shot of shots) {
    const before = join(baseline, shot);
    if (!existsSync(before)) continue;
    const a = readFileSync(before), b = readFileSync(join(out, shot));
    if (a.equals(b)) { diffs.push({ shot, pct: 0 }); continue; }
    const args: [string, string, number, number] = [a.toString("base64"), b.toString("base64"), CHANGED_PCT, CHANGED_PX];
    const r = await dp.evaluate(async ([a, b, min, minPx]) => {
      const load = async (s: string) => createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob());
      const [A, B] = await Promise.all([load(a), load(b)]);
      const w = Math.max(A.width, B.width), h = Math.max(A.height, B.height);
      const px = (img: ImageBitmap) => { const c = new OffscreenCanvas(w, h), x = c.getContext("2d")!; x.drawImage(img, 0, 0); return x.getImageData(0, 0, w, h).data; };
      const pa = px(A), pb = px(B);
      let n = 0;
      const changed = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) {
        const j = i * 4;
        if (Math.max(Math.abs(pa[j] - pb[j]), Math.abs(pa[j + 1] - pb[j + 1]), Math.abs(pa[j + 2] - pb[j + 2]), Math.abs(pa[j + 3] - pb[j + 3])) > 24) { changed[i] = 1; n++; }
      }
      const pct = Math.round((1e4 * n) / (w * h)) / 100;
      if (pct < min && n < minPx) return { pct };
      const toJpeg = async (c: OffscreenCanvas) => { const buf = await (await c.convertToBlob({ type: "image/jpeg", quality: 0.85 })).arrayBuffer(); let s = ""; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
      const d = new OffscreenCanvas(w, h), dx = d.getContext("2d")!;
      const img = dx.createImageData(w, h);
      for (let i = 0; i < w * h; i++) {
        const j = i * 4;
        if (changed[i]) { img.data[j] = 255; img.data[j + 1] = 0; img.data[j + 2] = 60; } else { img.data[j] = 255 - (255 - pb[j]) * 0.25; img.data[j + 1] = 255 - (255 - pb[j + 1]) * 0.25; img.data[j + 2] = 255 - (255 - pb[j + 2]) * 0.25; }
        img.data[j + 3] = 255;
      }
      dx.putImageData(img, 0, 0);
      const s = new OffscreenCanvas(A.width + 16 + B.width, h), sx = s.getContext("2d")!;
      sx.fillStyle = "#fff"; sx.fillRect(0, 0, s.width, h); sx.drawImage(A, 0, 0); sx.drawImage(B, A.width + 16, 0);
      return { pct, diff: await toJpeg(d), compare: await toJpeg(s) };
    }, args);
    const d: ShotDiff = { shot, pct: r.pct };
    if (r.diff && r.compare) {
      d.diff = `diff-${shot.replace(/\.png$/, ".jpg")}`; d.compare = `compare-${shot.replace(/\.png$/, ".jpg")}`;
      writeFileSync(join(out, d.diff), Buffer.from(r.diff, "base64"));
      writeFileSync(join(out, d.compare), Buffer.from(r.compare, "base64"));
    }
    diffs.push(d);
  }
  return diffs;
}


/** The commit the screenshots show: `--commit`, else HEAD of the checkout the run is started in (none outside one). */
function commitOf(commit: string | undefined): string | undefined {
  if (commit) return commit;
  try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return undefined; }
}

function slugs(pages: Page[]): Map<string, string> {
  const m = new Map<string, string>(), used = new Set<string>();
  for (const p of pages) {
    const s = (p.path.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") || "home").slice(0, 60);
    let slug = s;
    for (let n = 2; used.has(slug); n++) slug = `${s}-${n}`;
    used.add(slug); m.set(p.path, slug);
  }
  return m;
}

const list = (v: string | undefined, d: number[]): number[] => (v ? v.split(",").filter(Boolean).map(Number) : d);
// A --themes or --states value: only the names the engine knows, or null.
const names = <T extends string>(v: string | undefined, all: readonly T[], d: T[]): T[] | null => {
  const got = v ? v.split(",").filter(Boolean).map((s) => all.find((x) => x === s)) : d;
  return got.every((x): x is T => x !== undefined) ? got : null;
};
const PAGE_MAX = 120, CAPTURE_TIMEOUT = 60_000;
export const WIDTHS = [390, 768, 1024, 1280, 1512, 1920, 2560];

export async function captureCommand(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    out: { type: "string", default: "ui-review" }, "pages-file": { type: "string" }, map: { type: "string" }, paths: { type: "string" },
    widths: { type: "string" }, themes: { type: "string" }, states: { type: "string" }, resume: { type: "boolean" }, baseline: { type: "string" },
    commit: { type: "string" }, workers: { type: "string" },
    mode: { type: "string" }, session: { type: "string" },
  } });
  const base = positionals.find((a) => /^https?:\/\//.test(a));
  if (!base) { console.error("usage: ui-review capture <url> --out <dir> [--map f | --pages-file f | --paths /,/x] [--widths ..] [--themes ..] [--states ..] [--resume] [--baseline <dir>] [--commit sha] [--workers 4] [--mode read|test-write|any] [--session state.json]"); return 2; }
  const mode = modeOf(v.mode, base);
  if (!mode) { console.error("ui-review capture: --mode is read, test-write or any"); return 2; }
  let session: ReturnType<typeof readSession> | null = null;
  try { session = v.session ? readSession(v.session) : null; } catch (e) { console.error(`ui-review: ${errText(e)}`); return 2; }
  const out = v.out!;
  mkdirSync(out, { recursive: true });
  const runFile = join(out, "run.json");
  const prior = v.resume && existsSync(runFile) ? readRun(out) : null;
  const commit = commitOf(v.commit);
  if (prior && (prior.base !== base || prior.commit !== commit)) { console.error(`ui-review: --resume of a run of ${prior.base} at ${prior.commit ?? "an unknown commit"}, not ${base} at ${commit ?? "an unknown commit"}: start a new --out`); return 2; }
  const widths = prior?.widths ?? list(v.widths, WIDTHS);
  const themes = prior?.themes ?? names<Theme>(v.themes, ["light", "dark"], ["light", "dark"]);
  const states = prior?.states ?? names<State>(v.states, ["default", "empty", "error", "loading"], ["default"]);
  if (!themes || !states) { console.error("ui-review capture: --themes are light or dark; --states are default, empty, error or loading"); return 2; }
  const baseline = v.baseline ?? prior?.baseline;
  let pages = prior?.pages;
  if (!pages) {
    try {
      pages = v.paths ? v.paths.split(",").map((path): Page => ({ path, source: "feature-map" })) : await pageList(base, { featureMap: v.map, pagesFile: v["pages-file"], crawl: true, session: session?.state, mode });
    } catch (e) { console.error(`ui-review: ${errText(e)}`); return 2; }
  }
  const frozenAt = (baseline && readReport(baseline)?.frozenAt) || prior?.frozenAt || new Date().toISOString();
  writeFileSync(runFile, JSON.stringify({ base, commit, frozenAt, pages, widths, themes, states, baseline }, null, 2));
  const q = openQueue(join(out, "queue.json"), pages, { widths, themes, states, max: PAGE_MAX, resume: !!v.resume });
  // A resume with nothing left to capture, whose report covers the whole queue, keeps it: rewriting it would drop its review, bugs and spend.
  const kept = v.resume ? readReport(out) : null;
  const left = q.counts();
  if (kept && left.done && !q.items.some((i) => i.status === "todo") && JSON.stringify(kept.coverage) === JSON.stringify(left) && (!v.baseline || v.baseline === prior?.baseline)) {
    console.log(`${join(out, "report.md")}: nothing left to capture; the report is kept as it was`);
    return kept.blocking?.length ? 1 : 0;
  }
  const slug = slugs(pages);
  const widest = Math.max(...widths), narrowest = Math.min(...widths), motionWidth = widths.includes(1512) ? 1512 : widest;
  const b = await launch({ out, politeness: { origin: new URL(base).origin, rps: 4 }, mode, session: session?.state });
  const t0 = Date.now();
  // This pass's own captures: a resumed queue's earlier ones count as coverage, never as this pass reaching the app.
  const todo0 = q.items.filter((i) => i.status === "todo").length;
  let capturedNow = 0;
  // A capture that lands on the sign-in page is redone after one re-login (workers share it: the first to notice signs in, the rest take the new session); still signed out ends the session.
  let generation = 0, relogins = 0, relogging: Promise<boolean> | undefined, ended = false;
  const reloginOnce = (seen: number) => {
    if (seen < generation) return Promise.resolve(true);
    return (relogging ??= relogin(v.session!).then((state) => { b.guard.seed(state); relogins++; generation++; return true; }, () => false).finally(() => { relogging = undefined; }));
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Number(v.workers ?? 4)) }, async () => {
      let ctx = await workerContext(b.browser, frozenAt), gen = generation;
      let dp: PwPage | undefined;
      const diffPage = async () => (dp ??= await ctx.newPage());
      // ignore: closing what is already closed
      const fresh = async () => { await ctx.close().catch(() => {}); ctx = await workerContext(b.browser, frozenAt); gen = generation; dp = undefined; };
      for (let item = q.next(); item; item = q.next()) {
        const it = item;
        if (ended) { q.failed(it, "session ended", true); continue; }
        let timer: NodeJS.Timeout | undefined;
        try {
          const once = () => Promise.race([
            capture(ctx, base, it, { out, frozenAt, slug: slug.get(it.page) ?? "page", widest: it.width === widest, first: it.theme === themes[0], phone: it.width === narrowest && it.width < 600, motion: it.width === motionWidth && it.theme === themes[0], motionClicks: mode === "any", baseline, diffPage, blocked: b.blocked }),
            new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`timed out after ${CAPTURE_TIMEOUT / 1000} s`)), CAPTURE_TIMEOUT); }),
          ]);
          let c = await once();
          if (session && pathOfUrl(urlOf(base, it.page, it.theme)) !== session.meta.loginPath && (await signedOut(await pageOf(ctx), session.meta))) {
            clearTimeout(timer);
            if (!(await reloginOnce(gen))) { ended = true; q.failed(it, "session ended", true); continue; }
            await fresh();
            c = await once();
            if (await signedOut(await pageOf(ctx), session.meta)) { ended = true; q.failed(it, "session ended", true); continue; }
          }
          q.done(it, c);
          capturedNow++;
        } catch (e) {
          q.failed(it, errText(e).split("\n")[0].slice(0, 200));
          await fresh();
        } finally { clearTimeout(timer); }
      }
      // ignore: closing what is already closed
      await ctx.close().catch(() => {});
    }));
  } finally { await b.close(); }
  const secs = Math.round((Date.now() - t0) / 1000);

  let caps = q.captures();
  const notes: string[] = [];
  const shotOf = new Map(caps.filter((c) => c.state === "default").map((c) => [keyOf(c).replace(/\|default$/, ""), c.shots[0]]));
  caps = caps.filter((c) => {
    if (c.state === "default") return true;
    const d = shotOf.get(keyOf(c).replace(/\|[a-z]+$/, ""));
    const dropped = !!c.shots[0] && !existsSync(join(out, c.shots[0]));
    if (!dropped && (!d || !c.shots[0] || !readFileSync(join(out, d)).equals(readFileSync(join(out, c.shots[0]))))) return true;
    for (const s of c.shots) rmSync(join(out, s), { force: true });
    notes.push(`${c.page} ${c.width}px ${c.theme}: the ${c.state} state is not reachable (it looks just like the default)`);
    return false;
  });
  for (const i of q.items) if (i.status === "failed") notes.push(`${i.page} ${i.width}px ${i.theme}${i.state === "default" ? "" : ` (${i.state})`}: not captured: ${i.why}`);
  const counts = q.counts();
  if (relogins) notes.push(`the session ended during the run: re-signed in ${relogins} time${relogins > 1 ? "s" : ""} (${session!.meta.rung}) and redid those pages`);
  const r = writeReport(out, { version: 2, target: base, ...(commit ? { commit } : {}), frozenAt, model: "", coverage: counts, captures: caps, improvements: [], motion: [], bugs: [], notes, cost_usd: 0, blocked: b.blocked(), ...(session ? { session: { rung: session.meta.rung, relogins } } : {}) });
  console.log(`${join(out, "report.md")}: ${counts.done}/${counts.total} captures in ${secs} s, ${r.blocking!.length} blocking, ${r.preexisting!.length} already on this base, ${caps.reduce((n, c) => n + c.shots.length, 0)} screenshots${counts.failed ? `, ${counts.failed} failed` : ""}${counts.deferred ? `, ${counts.deferred} deferred` : ""}`);
  if (!counts.done || (todo0 && !capturedNow)) { console.error("ui-review: nothing was captured (is the app up?)"); return 2; }
  return r.blocking!.length ? 1 : 0;
}
