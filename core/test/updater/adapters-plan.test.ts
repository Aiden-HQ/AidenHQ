import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { factsOf } from "../../src/runtime/settings-host.ts";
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
      const manifest = Bun.YAML.parse(readFileSync(join(modules, a.module, "manifest.yaml"), "utf8")) as { connections: Record<string, { transport: { kind: string; service?: string } }>; setup_flows?: { steps: { secret?: string }[] }[] };
      // The image the distro builds is named for the module, and the service is the one the connection's transport names.
      expect(a.image).toBe(`${a.module}-adapter`);
      expect(release.images[a.image]).toBeDefined();
      expect(Object.values(manifest.connections).filter((c) => c.transport.kind === "adapter").map((c) => c.transport.service)).toEqual([a.service]);
      // Legacy kept the session in the service's data folder.
      expect(a.legacy?.dir).toBe(`modules/${a.module}/${a.service}`);
      // The secrets mounted are exactly the ones the board's paste steps write.
      expect(a.secrets.sort()).toEqual((manifest.setup_flows ?? []).flatMap((f) => f.steps.flatMap((s) => (s.secret ? [s.secret] : []))).sort());
    }
  });

  test("an adapter's connection makes its module a foreign runtime the host places, as a module's own service does", () => {
    const m = (manifest: object) => factsOf({ name: "x", tier: "official", manifest } as never).foreign;
    expect(m({ connections: { c: { transport: { kind: "adapter", service: "x-live" }, tools: { read: [], write: [] } } } })).toBe(true);
    expect(m({ connections: { c: { transport: { kind: "mcp", url: "https://x.example/mcp", auth: "none" }, tools: { read: [], write: [] } } } })).toBe(false);
  });
});

describe("what a cutover carries of an adapter", () => {
  const facts = (data: string[], vault: string[]) => ({ dataHas: (rel: string) => data.includes(rel), vaultNames: vault });

  test("the session folder, the key and the pasted secrets, each by name", () => {
    const plans = adapterPlans(release, facts(["modules/telegram/telegram-live/tdlib", "modules/whatsapp/whatsapp-live/wa"], ["telegram_tdlib_key", "telegram_api_id", "telegram_api_hash"]));
    expect(plans.map(adapterLine)).toEqual([
      "telegram (adapter): carries its session (tdlib) into the adapter's volume; key telegram_tdlib_key; secrets telegram_api_id, telegram_api_hash",
      "whatsapp (adapter): carries its session (wa) into the adapter's volume",
    ]);
  });

  test("a session without its key is named, never carried; pasted values legacy never kept are named to paste", () => {
    const [t] = adapterPlans(release, facts(["modules/telegram/telegram-live/tdlib"], ["telegram_api_id"]));
    expect(t?.copy).toBeNull();
    expect(t?.keys).toEqual([]);
    expect(adapterLine(t!)).toContain("telegram_tdlib_key is missing");
    expect(adapterLine(t!)).toContain("telegram_api_hash: legacy kept no value");
  });

  test("an adapter legacy never ran has no plan, and a key without a session says so", () => {
    expect(adapterPlans(release, facts([], []))).toEqual([]);
    const [t] = adapterPlans(release, facts([], ["telegram_tdlib_key", "telegram_api_id", "telegram_api_hash"]));
    expect(adapterLine(t!)).toBe("telegram (adapter): carries key telegram_tdlib_key; secrets telegram_api_id, telegram_api_hash. Not carried: its session: legacy kept none under modules/telegram/telegram-live; pair it on the board");
  });
});
