// routes.ts's in-page code: `HELPERS` runs in the page (window.__uiRoutes), so it may use nothing from this module's scope;
// `routeOf` is the prelude's (browser.ts), and `risky` is the write words' regex source (guard.ts RISKY_LABEL).
import type { PageUi } from "./browser.ts";

export type View = { route: string; status: number; blank: boolean; text: string; all: string }; // text: main region (else page); all: whole page
export type Snap = { origin: string; route: string; scrollY: number; focus: string; html: string; live: string; reqs: number };

export const HELPERS = (risky: string) => {
  const { routeOf } = (window as unknown as { __ui: PageUi }).__ui; // as: PAGE_PRELUDE (browser.ts) sets it
  const seen = (e: Element) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && !e.closest("[inert], [aria-hidden=true]"); };
  const label = (e: Element) => (e.getAttribute("aria-label") || e.textContent || e.getAttribute("title") || e.tagName).trim().replace(/\s+/g, " ").slice(0, 40);
  const here = () => routeOf(new URL(location.href));
  const appLink = (a: HTMLAnchorElement) => { const u = new URL(a.href, location.href); return u.origin === location.origin && !a.target && !a.hasAttribute("download") && !u.pathname.startsWith("/api/") && !/\.(?!html?$)[a-z0-9]{2,5}$/i.test(u.pathname) && !/log-?out|sign-?out/i.test(u.pathname + u.hash + " " + a.textContent) && seen(a); };
  const links = () => ([...document.querySelectorAll("a[href]")] as HTMLAnchorElement[]).filter(appLink); // as: DOM narrowing of an element its selector names
  // Links to other routes, never one named for an action (an anchor can carry a click handler that writes).
  const routeLinks = () => links().filter((a) => routeOf(new URL(a.href)) !== here() && !RISKY_RE.test(a.getAttribute("aria-label") || a.textContent || ""))
    .map((a) => ({ href: a.getAttribute("href"), to: routeOf(new URL(a.href)), label: label(a), nav: !!a.closest("nav,header,aside,[role=navigation]") }));
  // Links to this page: a path link or in-page anchor (a hash router's link to its current route does nothing by design).
  const sameLinks = () => links().filter((a) => { const u = new URL(a.href); return routeOf(u) === here() && !u.hash.startsWith("#/") && !(a.closest("header, [role=banner], [data-slot=sidebar-header]") && !a.closest("nav, [role=navigation]") && u.pathname === "/") && !RISKY_RE.test(a.getAttribute("aria-label") || a.textContent || ""); });
  const RISKY_RE = new RegExp(`\\b(${risky})\\b`, "i");
  const controls = () => [...document.querySelectorAll("button, [role=button], [role=tab], [role=option], [role=menuitem], [role=switch], [role=checkbox], [role=link], summary, input[type=checkbox], input[type=radio], [onclick]")]
    .filter((e) => seen(e) && !(e as HTMLButtonElement).disabled && e.getAttribute("aria-disabled") !== "true" && !(e.closest("form") && (e as HTMLButtonElement).type === "submit") && !(e.tagName === "A" && (e as HTMLAnchorElement).href) && !current(e)) // as: DOM narrowing of an element its selector names
    .filter((e) => !RISKY_RE.test(e.getAttribute("aria-label") || e.textContent || ""));
  // Selected/current/pressed: clicking again rightly does nothing.
  const current = (e: Element) => e.getAttribute("aria-selected") === "true" || e.getAttribute("aria-pressed") === "true" || (e.hasAttribute("aria-current") && e.getAttribute("aria-current") !== "false")
    || /^(active|on)$/.test(e.getAttribute("data-state") ?? "") || ((e as HTMLInputElement).type === "radio" && (e as HTMLInputElement).checked); // as: DOM narrowing of an element its selector names
  const kindOf = (e: Element) => e.tagName === "BUTTON" ? "button" : e.getAttribute("role") || (e as HTMLInputElement).type || e.tagName.toLowerCase(); // as: DOM narrowing of an element its selector names
  const brand = (home: string) => {
    const all = ([...document.querySelectorAll("header a[href], [role=banner] a[href], [data-slot=sidebar-header] a[href], nav a[href]")] as HTMLAnchorElement[]) // as: DOM narrowing of an element its selector names
      .filter((a) => a.closest("header, [role=banner], [data-slot=sidebar-header]") && !a.closest("nav, [role=navigation]") && seen(a) && new URL(a.href).origin === location.origin);
    return all.find((a) => [home, "/"].includes(routeOf(new URL(a.href)))) ?? all.find((a) => /brand|logo|home/i.test(`${a.className} ${a.id} ${a.getAttribute("aria-label") ?? ""}`));
  };
  const view = () => {
    const empty = (e: Element) => !(e as HTMLElement).innerText.trim() && !e.querySelector("img, svg, canvas, video, iframe, input, textarea, select"); // as: DOM narrowing of an element its selector names
    // Told by the main region's text (frame and nav are alike on every page), else the page's.
    const main = document.querySelector("main, [role=main]") as HTMLElement | null; // as: DOM narrowing of an element its selector names
    const parts = [document.querySelector("#root, #app, #__next, [data-reactroot]"), main].filter(Boolean) as Element[]; // as: DOM narrowing of an element its selector names
    return { route: here(), status: (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.responseStatus ?? 0, // as: DOM narrowing of an element its selector names
      blank: parts.length ? parts.some(empty) : !(document.body?.innerText || "").trim(), text: (main?.innerText.trim() ? main.innerText : document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 20000),
      all: (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 20000) };
  };
  const snap = () => {
    const html = document.documentElement.outerHTML.replace(/\sdata-ui-review-[a-z-]+(="[^"]*")?/g, "");
    let h = 0;
    for (let i = 0; i < html.length; i++) h = (Math.imul(31, h) + html.charCodeAt(i)) | 0;
    const live = [...document.querySelectorAll("input, select, textarea")].map((e) => { const x = e as HTMLInputElement & HTMLSelectElement; return [x.type, x.checked, x.selectedIndex, x.value].join(":"); }).join("|"); // as: DOM narrowing of an element its selector names
    const inner = [...document.querySelectorAll("*")].reduce((n, e) => n + e.scrollTop, 0);
    const f = document.activeElement;
    return { origin: location.origin, route: here(), scrollY: Math.round(scrollY + inner), focus: f && f !== document.body ? (f.tagName + " " + label(f)) : "", html: h + ":" + html.length, live, reqs: (window as unknown as { __uiReview?: { started: number } }).__uiReview?.started ?? 0 }; // as: DOM narrowing of an element its selector names
  };
  const mark = (attr: string, e: Element | undefined) => { document.querySelectorAll(`[${attr}]`).forEach((x) => x.removeAttribute(attr)); if (!e) return false; e.setAttribute(attr, ""); return true; };
  (window as unknown as { __uiRoutes: unknown }).__uiRoutes = { routeLinks, sameLinks, controls, kindOf, label, brand, view, snap, mark, here }; // as: DOM narrowing of an element its selector names
};
export type R = { routeLinks(): { href: string; to: string; label: string; nav: boolean }[]; sameLinks(): HTMLAnchorElement[]; controls(): Element[]; kindOf(e: Element): string; label(e: Element): string; brand(home: string): HTMLAnchorElement | undefined; view(): View; snap(): Snap; mark(attr: string, e: Element | undefined): boolean };
