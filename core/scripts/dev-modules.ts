// The official modules the dev loop's module host loads: a copy of core/modules (every module the dev agents name is ported).
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** A fresh directory with every core/modules module; the caller leaves it to the OS temp cleanup. */
export function devModulesDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahq-dev-modules-"));
  cpSync(fileURLToPath(new URL("../modules/", import.meta.url)), dir, { recursive: true, dereference: true });
  return dir;
}
