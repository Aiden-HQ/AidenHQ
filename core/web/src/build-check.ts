// A tab left open across a deploy keeps running the old build's JavaScript: its cached chunks never 404, so the
// vite:preloadError path (main.tsx) never fires. The session read carries the server's build id (`SessionView.build`); the
// app reads it again when the tab comes back and every five minutes while it is visible, and offers the reload (the
// owner's: an unsaved edit lives only in React state) when it differs from the build this page booted with.

/** The build id the page booted with: its module script's hashed filename (`index-<hash>.js`), or "" in dev. */
export function bootedBuild(): string {
  const src = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute("src") ?? "";
  return /\/assets\/([^/]+)$/.exec(src)?.[1] ?? "";
}

/** Calls `check` when the tab becomes visible and every five minutes while it is; returns the stop. */
export function recheckBuild(check: () => unknown): () => void {
  const run = () => document.visibilityState === "visible" && void check();
  document.addEventListener("visibilitychange", run);
  const timer = setInterval(run, 5 * 60_000);
  return () => (document.removeEventListener("visibilitychange", run), clearInterval(timer));
}
