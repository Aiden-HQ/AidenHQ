// What the page-side code (the `page.evaluate` callbacks) finds on `window`: PAGE_PRELUDE (browser.ts) sets `__ui`, HELPERS
// (route-helpers.ts) sets `__uiRoutes`, the readiness and motion passes set the counters, and the axe-core script sets `axe`.
import type { PageUi } from "./browser.ts";
import type { R } from "./route-helpers.ts";

declare global {
  interface Window {
    __ui: PageUi;
    __uiRoutes: R;
    __uiReview?: { pending: number; changed: boolean; lcp: number; cls: number };
    __shift?: number;
    axe: { run(c: Document, o: unknown): Promise<{ violations: { id: string; impact: string; help: string; nodes: { target: string[] }[] }[] }> };
  }
}
