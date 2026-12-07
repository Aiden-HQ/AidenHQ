// The worker entry: the module's tools (main.ts) plus its cutover import op, which lives apart so the tools file stays the
// tools' alone.
import { defineModule } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import tools from "./main.ts";

export default defineModule({ ...tools, ops: { ...tools.ops, legacy_import: legacyImport } });
