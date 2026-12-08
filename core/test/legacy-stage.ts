import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostWorld } from "./modhost-world.ts";

/**
 * Runs a module's `legacy_import` op on stores staged the production way: copied into the module's own read-only
 * `/legacy` slot (`workers.legacyFor`), where its sandboxed worker reads them, never at a host path.
 */
export async function legacyInvoke(h: Pick<HostWorld, "host">, module: string, root: string, rels: string[], idmap: { tasks?: Record<string, string>; numbers?: Record<string, string>; agents?: Record<string, string>; markers?: Record<string, string>; keys?: Record<string, string>; identifiers?: Record<string, string> } = {}, warehouse: Record<string, Record<string, unknown>[]> = {}) {
  const slot = h.host.workers.legacyFor(module);
  if (!slot) throw new Error(`module ${module} has no worker slot`);
  const dir = join(slot.dir, module);
  try {
    const files = rels.map((rel) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      copyFileSync(join(root, rel), join(dir, rel));
      return { rel, path: `${slot.at}/${module}/${rel}` };
    });
    return await h.host.workers.invoke(module, `legacy_import:${module}`, { files, idmap: { tasks: {}, numbers: {}, agents: {}, markers: {}, keys: {}, identifiers: {}, ...idmap }, warehouse }, 20_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
