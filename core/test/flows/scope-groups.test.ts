import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { declsOf } from "../../src/runtime/index.ts";

// What each shipped module's Connect offers the owner to pick (the picker reads these), from the real manifests.
const decls = (module: string) => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "../../modules", module, "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return declsOf([{ name: module, manifest: parsed.manifest }], undefined).flatMap((d) => (d.signin ? [d.signin] : []));
};

test("every optional scope group of a shipped module has words of its own, and Connect has a pick to offer", () => {
  for (const module of ["slack", "microsoft", "github", "jira"]) {
    const signin = decls(module).find((s) => (s.groups?.length ?? 0) > 0);
    expect(signin?.groups?.length).toBeGreaterThan(0);
    for (const g of signin?.groups ?? []) expect(g.label).not.toBe(g.id);
  }
});

test("Microsoft offers read-only mail and calendar beside the changing groups, and starts with mail and calendar ticked", () => {
  const groups = decls("microsoft").flatMap((s) => s.groups ?? []);
  expect(groups.map((g) => [g.id, g.on])).toEqual([["mail_read", false], ["mail", true], ["calendar_read", false], ["calendar", true]]);
  expect(groups.find((g) => g.id === "mail_read")?.scopes).toEqual(["Mail.Read"]);
  expect(groups.find((g) => g.id === "calendar_read")?.scopes).toEqual(["Calendars.Read"]);
});

test("Slack starts with reads only: no group that writes is ticked", () => {
  const groups = decls("slack").flatMap((s) => s.groups ?? []);
  expect(groups.map((g) => g.id)).toEqual(["post", "react", "channels", "files"]);
  expect(groups.some((g) => g.on)).toBe(false);
});

test("GitHub's CI group starts ticked while the ci module that requires it is loaded, and not otherwise", () => {
  const load = (module: string) => {
    const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "../../modules", module, "manifest.yaml"), "utf8")), "official");
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    return { name: module, manifest: parsed.manifest };
  };
  const ci = (mods: { name: string; manifest: ReturnType<typeof load>["manifest"] }[]) => declsOf(mods, undefined).flatMap((d) => d.signin?.groups ?? []).find((g) => g.id === "ci")?.on;
  expect(ci([load("github")])).toBe(false);
  expect(ci([load("github"), load("ci")])).toBe(true);
});
