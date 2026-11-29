import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The web build's id: a hash over the names of its hashed assets. A deploy writes a new entry chunk name, so the id changes
 * even when a tab's cached chunks keep the old page running (main.tsx's build check).
 */
export function buildIdOf(staticDir: string): string {
  const names = readdirSync(join(staticDir, "assets")).filter((name) => name.endsWith(".js")).sort();
  return createHash("sha256").update(names.join("\n")).digest("hex").slice(0, 16);
}

/** Read once per process: the assets a deploy writes replace the directory and restart the board. */
export function buildIdOnce(staticDir: string): string {
  try {
    return buildIdOf(staticDir);
  } catch {
    // No build beside the server (a dev server, or a test): no id, so no tab reloads on a comparison that can't differ.
    return "";
  }
}
