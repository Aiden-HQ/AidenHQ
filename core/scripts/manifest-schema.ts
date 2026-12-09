// The module manifest's JSON Schema (`core/sdk/manifest.schema.json`), generated from the SDK's zod `Manifest`: the
// published form of the public manifest contract. `bun core/scripts/manifest-schema.ts --write` regenerates it; the SDK
// test fails while the committed file differs. Cross-key rules (superRefine) and tier powers are checked by the loader only.
import { writeFileSync } from "node:fs";
import { z } from "zod";
import { Manifest, MODULE_API } from "../sdk/src/manifest.ts";

export const SCHEMA_FILE = new URL("../sdk/manifest.schema.json", import.meta.url);

export function manifestSchema(): string {
  const schema = { ...z.toJSONSchema(Manifest, { io: "input" }), title: `AidenHQ module manifest (module API ${MODULE_API})` };
  return `${JSON.stringify(schema, null, 2)}\n`;
}

if (import.meta.main && process.argv.includes("--write")) writeFileSync(SCHEMA_FILE, manifestSchema());
