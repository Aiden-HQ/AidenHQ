// The page list: the app's feature map if any, else pages.json, else a same-origin link crawl (depth 2, at most 120 pages) plus sitemap.xml. Every path is on the app under review; a hash router's routes ("/#/a") are pages of their own.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { launch, ready, routeOf, workerContext } from "./browser.ts";
import { type Mode, modeOf, type StorageState } from "./guard.ts";
import type { Page, PageKind } from "./types.ts";
import { errText } from "./text.ts";

const CRAWL_MAX = 120, CRAWL_DEPTH = 2, DEFAULT_MAP = "feature-map.json";
const KINDS: PageKind[] = ["dashboard", "list", "detail", "form", "settings", "timeline", "marketing", "other"];
const isKind = (k: unknown): k is PageKind => KINDS.some((x) => x === k);
type Entry = string | { path?: unknown; shows?: unknown; kind?: unknown };

/** A path relative to the app's URL, on the app (a protocol-relative "//host" would leave it). */
const onApp = (base: string, p: unknown): p is string => typeof p === "string" && /^[/#?]/.test(p) && !p.startsWith("//") && new URL(p, base).origin === new URL(base).origin;

function read(file: string, base: string, source: Page["source"]): Page[] {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new Error(`${file} is not valid JSON: ${errText(e)}`); }
  const list: unknown = Array.isArray(raw) ? raw : typeof raw === "object" && raw ? Reflect.get(raw, "pages") : undefined;
  const pages = (Array.isArray(list) ? list : []).map((e: Entry) => (typeof e === "string" ? { path: e } : e));
  const onPaths = pages.filter((p): p is typeof p & { path: string } => onApp(base, p?.path));
  if (!pages.length || onPaths.length !== pages.length)
    throw new Error(`${file} needs {"pages": [{"path": "/…", "shows": "what should be visible"}]} (or a list of them), at least one, each a path on this app`);
  return onPaths.map((p) => ({ path: p.path, source, ...(typeof p.shows === "string" ? { shows: p.shows } : {}), ...(isKind(p.kind) ? { kind: p.kind } : {}) }));
}

export async function pageList(base: string, o: { featureMap?: string; pagesFile?: string; crawl: boolean; session?: StorageState | null; mode?: Mode }): Promise<Page[]> {
  if (o.featureMap) return read(o.featureMap, base, "feature-map");
  if (o.pagesFile) return read(o.pagesFile, base, "router");
  if (existsSync(DEFAULT_MAP)) return read(DEFAULT_MAP, base, "feature-map");
  if (!o.crawl) return [{ path: "/", source: "links" }];
  return crawl(base, o.session, o.mode ?? modeOf(undefined, base)!);
}

function pathOf(base: string, href: string): string | null {
  const u = new URL(href, base), b = new URL(base);
  if (u.origin !== b.origin || u.pathname.startsWith("/api/") || /\.(?!html?$)[a-z0-9]{2,5}$/i.test(u.pathname) || /log-?out|sign-?out/i.test(u.pathname + u.hash)) return null;
  return routeOf(u);
}

async function crawl(base: string, session: StorageState | null | undefined, mode: Mode): Promise<Page[]> {
  const found: Page[] = [], seen = new Set<string>();
  const add = (path: string, source: Page["source"]) => { if (seen.has(path) || found.length >= CRAWL_MAX) return false; seen.add(path); found.push({ path, source }); return true; };
  add(routeOf(new URL(base)), "links");
  const b = await launch({ politeness: { origin: new URL(base).origin, rps: 4 }, mode, session });
  try {
    const page = await (await workerContext(b.browser, new Date().toISOString())).newPage();
    let level = [found[0].path];
    for (let depth = 0; depth < CRAWL_DEPTH && level.length && found.length < CRAWL_MAX; depth++) {
      const nextLevel: string[] = [];
      for (const path of level) {
        try {
          await page.goto("about:blank");
          await page.goto(new URL(path, base).href, { waitUntil: "domcontentloaded", timeout: 15000 });
          await ready(page);
          const hrefs = await page.$$eval<string[], HTMLAnchorElement>("a[href]", (as) => as.filter((a) => !a.target && !a.hasAttribute("download")).map((a) => a.href));
          for (const h of hrefs) { const p = pathOf(base, h); if (p && add(p, "links")) nextLevel.push(p); }
        } catch { /* ignore: a page that doesn't open adds no links */ }
      }
      level = nextLevel;
    }
    // Through the crawl's own signed-in, guarded browser: an app reached through a mapped host or behind its session lists its sitemap there.
    try {
      const r = await page.goto(new URL("/sitemap.xml", base).href, { waitUntil: "domcontentloaded", timeout: 10000 });
      if (r?.ok() && /^(application|text)\/xml\b/.test(r.headers()["content-type"] ?? ""))
        for (const m of (await r.text()).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) { const p = pathOf(base, m[1]); if (p) add(p, "sitemap"); }
    } catch { /* ignore: no sitemap */ }
  } finally { await b.close(); }
  return found;
}

export async function pagesCommand(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { out: { type: "string", default: "ui-review" }, map: { type: "string" }, "pages-file": { type: "string" } } });
  const base = positionals.find((a) => /^https?:\/\//.test(a));
  if (!base) { console.error("usage: ui-review pages <url> --out <dir> [--map feature-map.json] [--pages-file f]"); return 2; }
  let pages: Page[];
  try { pages = await pageList(base, { featureMap: v.map, pagesFile: v["pages-file"], crawl: true }); } catch (e) { console.error(`ui-review: ${errText(e)}`); return 2; }
  mkdirSync(v.out!, { recursive: true });
  writeFileSync(join(v.out!, "pages.json"), JSON.stringify(pages, null, 2));
  console.log(`${join(v.out!, "pages.json")}: ${pages.length} pages`);
  return 0;
}
