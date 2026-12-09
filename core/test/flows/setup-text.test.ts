// The official modules' setup steps tell the person what to do: the text lives once in each manifest, and the markers a step
// uses are the ones the Board fills (`{redirect_url}`, `{callback_note}`, `{scopes}`), never an unknown placeholder.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "@aidenhq/core-sdk";
import { parse } from "yaml";

const flowsOf = (module: string) => {
  const r = parseManifest(parse(readFileSync(join(import.meta.dir, "..", "..", "modules", module, "manifest.yaml"), "utf8")), "official");
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.manifest.setup_flows ?? [];
};
const textOf = (module: string, flow: string) => flowsOf(module).find((f) => f.id === flow)?.steps.map((s) => s.text ?? "").join("\n") ?? "";

test("only the markers the Board fills appear in a step's text", () => {
  for (const module of ["google", "slack", "microsoft", "hubspot", "telegram", "whatsapp", "channel-telegram", "channel-push"])
    for (const f of flowsOf(module)) for (const s of f.steps) for (const m of (s.text ?? "").matchAll(/\{([^}]*)\}/g)) expect(m[1]).toMatch(/^(redirect_url|callback_note|scopes|settings\.[a-z0-9_]+|#[a-z][a-z0-9_]*)$/);
});
