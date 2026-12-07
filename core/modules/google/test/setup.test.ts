import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { ownerAction } from "../../../src/modhost/index.ts";
import { GOOGLE } from "../src/client.ts";
import { google } from "../src/module.ts";

// Every `op` a setup step names is registered somewhere: a worker handler, or one of the module's own write tools.
test("every Google setup step's op has a handler in the module's worker", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const def = google(GOOGLE);
  for (const f of manifest.setup_flows ?? [])
    for (const s of f.steps) {
      if (!s.op) continue;
      const [, flow, step] = /^setup:([a-z0-9_-]+)\.([a-z0-9_]+)$/.exec(s.op) ?? [];
      expect(ownerAction(manifest, f.id, s.id) ?? def.setup?.[flow ?? ""]?.[step ?? ""]).toBeDefined();
    }
  expect(def.setup?.google?.way?.({ value: "create" }, undefined as never)).toEqual({ way: "create" });
});
