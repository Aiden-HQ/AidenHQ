import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";
import { ownerAction } from "../../../src/modhost/index.ts";

// An action step's op must name one of the module's own write tools, or the Board's press has nothing to run.
test("every Slack setup action presses one of the module's own write tools", () => {
  const parsed = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8")), "official");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const manifest = parsed.manifest;
  const actions = (manifest.setup_flows ?? []).flatMap((f) => f.steps.filter((s) => s.kind === "action").map((s) => ownerAction(manifest, f.id, s.id)));
  expect(actions).toEqual([{ connection: "slack_config", tool: "create_app" }, { connection: "slack_config", tool: "update_app" }]);
});
