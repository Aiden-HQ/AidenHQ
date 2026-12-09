// The module manifest's JSON Schema (`core/sdk/manifest.schema.json`), generated from the SDK's zod `Manifest`: the
// published form of the public manifest contract. `bun core/scripts/manifest-schema.ts --write` regenerates it; the SDK
// test fails while the committed file differs. Cross-key rules (superRefine) and tier powers are checked by the loader only.
import { writeFileSync } from "node:fs";
import { z } from "zod";
import { Manifest, MODULE_API } from "../sdk/src/manifest.ts";

export const SCHEMA_FILE = new URL("../sdk/manifest.schema.json", import.meta.url);

// zod names some string checks as formats JSON Schema doesn't define (`startsWith` as `starts_with`); the `pattern` beside
// each says the same, so only the standard formats are kept and strict validators (Ajv) compile the file.
const STANDARD_FORMATS = new Set(["date-time", "date", "time", "duration", "email", "idn-email", "hostname", "idn-hostname", "ipv4", "ipv6", "uri", "uri-reference", "iri", "iri-reference", "uuid", "uri-template", "json-pointer", "relative-json-pointer", "regex"]);
const standard = (_key: string, v: unknown) => (typeof v === "object" && v !== null && "format" in v && typeof v.format === "string" && !STANDARD_FORMATS.has(v.format) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "format")) : v);

export function manifestSchema(): string {
  const schema = { ...z.toJSONSchema(Manifest, { io: "input" }), title: `AidenHQ module manifest (module API ${MODULE_API})` };
  return `${JSON.stringify(schema, standard, 2)}\n`;
}

if (import.meta.main && process.argv.includes("--write")) writeFileSync(SCHEMA_FILE, manifestSchema());
