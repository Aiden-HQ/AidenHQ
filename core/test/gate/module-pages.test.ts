import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NATIVE_APPS_PAGE, parseManifest, type ModuleDef } from "@aidenhq/core-sdk";

// Every page an official module declares is served by its own code: `page:<id>` answers the view the manifest names, with the
// shared kit's markers for the frame to inline. A declared page nothing serves is a board frame that 502s.
const MODULES = join(import.meta.dirname, "..", "..", "modules");

for (const name of readdirSync(MODULES).sort()) {
  const file = join(MODULES, name, "manifest.yaml");
  if (!existsSync(file)) continue;
  const parsed = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
  if (!parsed.ok) throw new Error(`${name}: ${JSON.stringify(parsed.errors)}`);
  const manifest = parsed.manifest;
  for (const [id, page] of Object.entries(manifest.pages ?? {})) {
    if (id === NATIVE_APPS_PAGE && manifest.powers?.includes("apps_host")) continue;
    test(`${name} serves its page ${id}`, async () => {
      const entry = manifest.worker?.entry ?? "src/worker.ts";
      const def = (await import(pathToFileURL(join(MODULES, name, entry)).href)).default as ModuleDef;
      const view = def.ops?.page?.(id, null, {} as never) as { contents: { uri: string; mimeType: string; text: string }[] } | undefined;
      expect(view?.contents[0]?.uri).toBe(page.view ?? `ui://${name}/page`);
      expect(view?.contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
      expect(view?.contents[0]?.text).toContain("/*kit:js*/");
    });
  }
}
