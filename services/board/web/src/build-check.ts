/**
 * A tab left open across a deploy keeps running the old build's JavaScript: its cached chunks never 404, so the
 * vite:preloadError path never fires. Ask the server for its build id when the tab comes back and on a timer while it is
 * visible; when it differs from the one this page booted with, offer the new build instead of reloading under the owner (an
 * unsaved settings edit lives only in React state, and a reload would drop it). The reload is the owner's.
 */

/** How often a visible tab asks. A deploy is rare; a five-minute check costs one small request. */
export const BUILD_CHECK_MS = 5 * 60_000;

/** The build id the page booted with: its module script's hashed filename (`index-<hash>.js`), or "" in dev. */
export function bootedBuild(doc: Document = document): string {
  const src = doc.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute("src") ?? "";
  return /\/assets\/([^/]+)$/.exec(src)?.[1] ?? "";
}

/** The server's build id from an open GET's JSON, or "" when it doesn't answer one. */
export async function serverBuild(load: typeof fetch = fetch): Promise<string> {
  const res = await load("/api/session", { cache: "no-store", headers: { accept: "application/json" } });
  if (!res.ok) return "";
  const body = (await res.json()) as { build?: unknown };
  return typeof body.build === "string" ? body.build : "";
}

/**
 * Watch for a deploy: check when the tab becomes visible and on a timer while it is. Offer the new build only when the
 * server's id differs from the booted one (a matching id, a failed read or a dev server's empty id does nothing).
 */
export function watchBuild(opts: { booted: string; load?: typeof fetch; offer?: (build: string) => void; doc?: Document; every?: number }): () => void {
  const doc = opts.doc ?? document;
  const load = opts.load ?? fetch;
  const offer = opts.offer ?? (() => {});
  const every = opts.every ?? BUILD_CHECK_MS;
  let checking = false;
  const check = async () => {
    if (!opts.booted || checking) return;
    checking = true;
    try {
      const now = await serverBuild(load);
      if (now && now !== opts.booted) offer(now);
    } catch {
      // A network blip or a signed-out tab: try again on the next check.
    } finally {
      checking = false;
    }
  };
  const onVisible = () => {
    if (doc.visibilityState === "visible") void check();
  };
  doc.addEventListener("visibilitychange", onVisible);
  const timer = setInterval(() => {
    if (doc.visibilityState === "visible") void check();
  }, every);
  return () => {
    doc.removeEventListener("visibilitychange", onVisible);
    clearInterval(timer);
  };
}
