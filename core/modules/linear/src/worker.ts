import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import { linear } from "./source.ts";

export default defineModule({ ops: { legacy_import: legacyImport, source: sourceOps({ linear: linear() }) } });
