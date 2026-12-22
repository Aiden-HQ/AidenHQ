import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANIFEST_HEADER, numberProblem, parseManifest, SettingDecl } from "@aidenhq/core-sdk";
import { catalogOf, suggestAddress, whenActive, type ModuleFacts } from "../../src/settings/index.ts";
import { pgTest } from "../gates.ts";
import { hostWorld } from "../modhost-world.ts";

const root = new URL("../../../", import.meta.url);
const read = async (path: string): Promise<unknown> => Bun.YAML.parse(await Bun.file(new URL(path, root)).text());
const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const dirs = (path: string) => (existsSync(new URL(path, root)) ? readdirSync(new URL(path, root)) : []);

const facts = (name: string, settings: Record<string, unknown>, writeTools: string[] = []): ModuleFacts => ({
  name,
  tier: "official",
  requires: [],
  settings: Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, SettingDecl.parse(v)])),
  writeTools,
  safeguard: false,
  ownerGranted: false,
  foreign: false,
  validates: false,
  secrets: {},
});

test("every official module setting parses", async () => {
  const failures: string[] = [];
  const check = (where: string, block: unknown) => {
    if (!isMap(block)) return;
    for (const [key, raw] of Object.entries(block)) {
      const r = SettingDecl.safeParse(raw);
      if (!r.success) failures.push(`${where} ${key}: ${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
    }
  };
  for (const m of dirs("core/modules/")) {
    const file = `core/modules/${m}/manifest.yaml`;
    if (!existsSync(new URL(file, root))) continue;
    const doc = await read(file);
    if (isMap(doc)) check(file, doc.settings);
  }
  expect(failures).toEqual([]);
});

test("number and when rules match today", () => {
  const cases: [unknown, Parameters<typeof numberProblem>[1], string | null][] = [
    [1.5, { whole: true }, "a whole number"],
    ["x", {}, "a number"],
    [Number.NaN, {}, "a number"],
    [0, { min: 0, max: 100000, exclusiveMin: true }, "a number above 0 and at most 100,000"],
    [100001, { min: 0, max: 100000, exclusiveMin: true }, "a number above 0 and at most 100,000"],
    [50, { min: 0, max: 100000, exclusiveMin: true }, null],
    [0, { min: 1, max: 64, whole: true }, "a number from 1 to 64"],
    [65, { min: 1, max: 64, whole: true }, "a number from 1 to 64"],
    [64, { min: 1, max: 64, whole: true }, null],
    [0, { min: 1 }, "a number 1 or more"],
    [0, { min: 0, exclusiveMin: true }, "a number above 0"],
    [11, { max: 10 }, "a number at most 10"],
    [1234567, { max: 1000000 }, "a number at most 1,000,000"],
  ];
  for (const [value, bounds, want] of cases) expect(numberProblem(value, bounds)).toBe(want);

  const d = SettingDecl.parse({ title: "T", when: { login: "oidc" } });
  expect(whenActive(d, () => "accounts")).toBe(false);
  expect(whenActive(d, (k) => (k === "login" ? "oidc" : undefined))).toBe(true);
  expect(whenActive(SettingDecl.parse({ title: "T" }), () => undefined)).toBe(true);
});

test("a key declared twice fails the load naming both modules", () => {
  const { errors, catalog } = catalogOf([facts("one", { mode: { title: "Mode" } }), facts("two", { mode: { title: "Mode" } })]);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.module).toBe("two");
  expect(errors[0]?.why).toContain("one");
  expect(errors[0]?.why).toContain("two");
  expect(catalog.decl("mode")?.module).toBe("one");
});

test("a secret-looking key is refused at load, naming it", () => {
  const r = parseManifest({ ...MANIFEST_HEADER, name: "kit", title: "Kit", description: "A kit.", settings: { api_token: { title: "Token" } } }, "local");
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors.join("\n")).toContain("api_token");
});

const PATTERN = "^https://[a-z0-9-]+\\.lightdash\\.cloud/api/v1/mcp/?$";
const T = "https://{company}.lightdash.cloud/api/v1/mcp";

test("an address is guessed from a company's email domain, never a free mail one, and only when it fits the setting's pattern", () => {
  expect(suggestAddress(T, PATTERN, "dana@acme.com")).toBe("https://acme.lightdash.cloud/api/v1/mcp");
  expect(suggestAddress(T, PATTERN, "DANA@Acme-Labs.co.uk")).toBe("https://acme-labs.lightdash.cloud/api/v1/mcp");
  expect(suggestAddress(T, PATTERN, "dana@gmail.com")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@yahoo.co.uk")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@proton.me")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@localhost")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, "dana@-bad-.com")).toBeUndefined();
  expect(suggestAddress(T, PATTERN, undefined)).toBeUndefined();
  expect(suggestAddress(undefined, PATTERN, "dana@acme.com")).toBeUndefined();
  // A guess the setting would refuse is not offered.
  expect(suggestAddress("https://{company}.example.org", PATTERN, "dana@acme.com")).toBeUndefined();
  expect(suggestAddress(T, undefined, "dana@acme.com")).toBe("https://acme.lightdash.cloud/api/v1/mcp");
});

pgTest("the catalog is built once per module set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahq-catalog-"));
  mkdirSync(join(dir, "keyed"), { recursive: true });
  writeFileSync(join(dir, "keyed", "manifest.yaml"), ["protocol: 2", "version: 1.0.0", "core: ^3.0.0", "name: keyed", "title: Keyed", "description: A module with one setting.", "settings:", "  keyed_mode:", "    title: Mode", ""].join("\n"));
  const h = await hostWorld({ dirs: { local: dir } });
  try {
    const first = h.core.settings.catalog(h.ws);
    expect(h.core.settings.catalog(h.ws)).toBe(first);
    expect(h.host.registry.modules.has("keyed")).toBe(true);
    expect(h.core.settings.catalogErrors(h.ws)).toEqual([]);
    expect(first.decl("keyed_mode")?.module).toBe("keyed");
    // A new revision is a new module set: the catalog is built again.
    const m = h.host.registry.modules.get("keyed");
    if (!m) throw new Error("keyed did not load");
    expect(await h.host.publish({ ...m })).toEqual({ ok: true });
    expect(h.core.settings.catalog(h.ws)).not.toBe(first);
  } finally {
    await h.close();
  }
}, 60_000);

test("`represent` (Aiden answering when the owner is tagged) is off by default, so a fresh and an existing install start without it", () => {
  const { catalog } = catalogOf([]);
  expect(catalog.decl("represent")?.decl.default).toBe("off");
  expect(catalog.decl("represent")?.decl.values).toEqual(["on", "off"]);
});
