import { expect, test } from "bun:test";
import { readdirSync, existsSync } from "node:fs";
import { catalogOf, CORE_SETTINGS, numberProblem, SettingDecl, validateValue, whenActive, type ModuleFacts } from "../../src/settings/index.ts";

const root = new URL("../../../", import.meta.url);
const read = async (path: string): Promise<unknown> => Bun.YAML.parse(await Bun.file(new URL(path, root)).text());
const isMap = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const dirs = (path: string) => (existsSync(new URL(path, root)) ? readdirSync(new URL(path, root)) : []);

const facts = (name: string, settings: Record<string, unknown>, writeTools: string[] = []): ModuleFacts => ({
  name,
  tier: "official",
  requires: [],
  settings,
  writeTools,
  safeguard: false,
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
  for (const m of dirs("modules/")) {
    const file = `modules/${m}/module.yaml`;
    if (!existsSync(new URL(file, root))) continue;
    const doc = await read(file);
    if (isMap(doc)) check(file, doc.settings);
  }
  for (const m of dirs("core/modules/")) {
    const file = `core/modules/${m}/manifest.yaml`;
    if (!existsSync(new URL(file, root))) continue;
    const doc = await read(file);
    if (isMap(doc)) check(file, doc.settings);
  }
  check("kernel/settings.json", JSON.parse(await Bun.file(new URL("kernel/settings.json", root)).text()));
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

test("a writer tool must exist", () => {
  const settings = { mode: { title: "Mode", writers: ["kit.configure"] } };
  const bad = catalogOf([facts("kit", settings, [])]);
  expect(bad.errors).toHaveLength(1);
  expect(bad.errors[0]?.why).toContain("kit.configure");
  expect(bad.catalog.decl("mode")).toBeUndefined();
  const ok = catalogOf([facts("kit", settings, ["kit.configure"])]);
  expect(ok.errors).toEqual([]);
  expect(ok.catalog.decl("mode")?.module).toBe("kit");
});

test("a key declared twice fails the load naming both modules", () => {
  const { errors, catalog } = catalogOf([facts("one", { mode: { title: "Mode" } }), facts("two", { mode: { title: "Mode" } })]);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.module).toBe("two");
  expect(errors[0]?.why).toContain("one");
  expect(errors[0]?.why).toContain("two");
  expect(catalog.decl("mode")?.module).toBe("one");
});

test("a secret-looking key is refused at load", () => {
  const { errors, catalog } = catalogOf([facts("kit", { api_token: { title: "Token" } })]);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.why).toContain("api_token");
  expect(catalog.decl("api_token")).toBeUndefined();
});

test("only core settings apply on the host", () => {
  const { errors } = catalogOf([facts("kit", { kit_host: { title: "Host thing", apply: "host" } })]);
  expect(errors[0]?.why).toContain("apply: host");
});

test("core settings keep their rules", () => {
  for (const [key, decl] of Object.entries(CORE_SETTINGS)) {
    expect(SettingDecl.safeParse(decl).success).toBe(true);
    if (decl.default !== undefined) expect(validateValue(key, decl, decl.default)).toBeUndefined();
  }
  expect(CORE_SETTINGS.autonomy?.default).toBe("full");
  for (const gone of ["company_name", "backup_repository", "admin_hostname"]) expect(CORE_SETTINGS[gone]).toBeUndefined();
  expect(CORE_SETTINGS.exposure?.apply).toBe("host");
  expect(CORE_SETTINGS.owner_profile?.writers).toEqual(["core.record_decision"]);
});
