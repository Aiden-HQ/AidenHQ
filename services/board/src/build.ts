import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The web build's id: the main entry chunk's hashed filename, as index.html names it (`/assets/index-<hash>.js`). The page
 * reads the same name from its own module script, so a deploy's new entry is the one value both sides compare. A build
 * without a readable index.html (a dev server, or a test) has no id, and no tab reloads.
 */
export function buildIdOf(staticDir: string): string {
  const html = readFileSync(join(staticDir, "index.html"), "utf8");
  const src = /<script[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/.exec(html)?.[1] ?? "";
  return /\/assets\/([^/]+)$/.exec(src)?.[1] ?? "";
}

/** Read once per process: a deploy writes a new index.html and restarts the board. */
export function buildIdOnce(staticDir: string): string {
  try {
    return buildIdOf(staticDir);
  } catch {
    return "";
  }
}
