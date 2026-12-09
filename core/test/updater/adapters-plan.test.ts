import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { adapterLine, adapterPlans, adaptersOf, type CoreManifest } from "../../src/updater/index.ts";
import { TARGET, h } from "./world.ts";

// The adapters the release ships (`release-pins.json`'s `foreign`) and what a cutover carries of each, from names-only facts.

const pins = JSON.parse(readFileSync(new URL("../../release-pins.json", import.meta.url), "utf8")) as { foreign: Record<string, unknown> };
const release: CoreManifest = { ...TARGET, images: { ...TARGET.images, "telegram-adapter": `ghcr.io/aiden-hq/aidenhq-telegram-adapter@sha256:${h("a")}`, "whatsapp-adapter": `ghcr.io/aiden-hq/aidenhq-whatsapp-adapter@sha256:${h("b")}` }, foreign: pins.foreign };
const modules = new URL("../../modules/", import.meta.url).pathname;

describe("the release's adapters", () => {
  test("every module with an adapter folder is a foreign entry of the pins, on the image the release builds for it, with its own legacy path and its pasted secrets", () => {
    const withAdapter = readdirSync(modules).filter((m) => existsSync(join(modules, m, "adapter", "Dockerfile"))).sort();
    expect(withAdapter).toEqual(["telegram", "whatsapp"]);
    expect(adaptersOf(release).map((a) => a.module)).toEqual(withAdapter);
    for (const a of adaptersOf(release)) {
      const manifest = Bun.YAML.parse(readFileSync(join(modules, a.module, "manifest.yaml"), "utf8")) as { connections: Record<string, { transport: { kind: string; service?: string } }>; setup_flows?: { steps: { secret?: string }[] }[]; adapter_env?: Record<string, string> };
      // The image the distro builds is named for the module, and the service is the one the connection's transport names.
      expect(a.image).toBe(`${a.module}-adapter`);
      expect(release.images[a.image]).toBeDefined();
      expect(Object.values(manifest.connections).filter((c) => c.transport.kind === "adapter").map((c) => c.transport.service)).toEqual([a.service]);
      // The variables the release lets the kernel fill are exactly the module's `adapter_env`.
      expect([...a.env].sort()).toEqual(Object.keys(manifest.adapter_env ?? {}).sort());
      // Legacy kept the session in the service's data folder.
      expect(a.legacy?.dir).toBe(`modules/${a.module}/${a.service}`);
      // The secrets mounted are exactly the ones the board's paste steps write.
      expect(a.secrets.sort()).toEqual((manifest.setup_flows ?? []).flatMap((f) => f.steps.flatMap((s) => (s.secret ? [s.secret] : []))).sort());
    }
  });
});

describe("what a cutover carries of an adapter", () => {
  const facts = (data: string[], vault: string[]) => ({ dataHas: (rel: string) => data.includes(rel), vaultNames: vault });

  test("a session without its key is named, never carried; pasted values legacy never kept are named to paste", () => {
    const [t] = adapterPlans(release, facts(["modules/telegram/telegram-live/tdlib"], ["telegram_api_id"]));
    expect(t?.copy).toBeNull();
    expect(t?.keys).toEqual([]);
    expect(adapterLine(t!)).toContain("telegram_tdlib_key is missing");
    expect(adapterLine(t!)).toContain("telegram_api_hash: legacy kept no value");
  });

});
