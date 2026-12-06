/**
 * A tab left open across a deploy keeps running the old build's JavaScript: its cached chunks never 404, so the
 * vite:preloadError path never fires. Ask the server for its build id when the tab comes back and every five minutes while
 * it is visible; when it differs from the one this page booted with, offer the new build instead of reloading under the
 * owner (an unsaved settings edit lives only in React state). The reload is the owner's.
 */

/** The build id the page booted with: its module script's hashed filename (`index-<hash>.js`), or "" in dev. */
export function bootedBuild(): string {
  const src = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute("src") ?? "";
  return /\/assets\/([^/]+)$/.exec(src)?.[1] ?? "";
}

export function watchBuild(booted: string, offer: (build: string) => void) {
  if (!booted) return;
  const check = async () => {
    if (document.visibilityState !== "visible") return;
    try {
      const res = await fetch("/api/session", { cache: "no-store", headers: { accept: "application/json" } });
      const { build } = (await res.json()) as { build?: unknown };
      if (typeof build === "string" && build && build !== booted) offer(build);
    } catch {
      // ignore: A network blip or a signed-out tab: try again on the next check.
    }
  };
  document.addEventListener("visibilitychange", check);
  setInterval(check, 5 * 60_000);
}
