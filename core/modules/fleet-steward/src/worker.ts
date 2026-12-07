import { defineModule } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";

// The Steward runs as an agent on the core's own tools; its worker only reads the legacy state at cutover.
export default defineModule({ ops: { legacy_import: legacyImport } });
