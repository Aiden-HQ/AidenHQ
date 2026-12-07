import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { handle } from "./chat.ts";
import legacyImport from "./legacy-import.ts";
import { whatsapp } from "./source.ts";

export default defineModule({
  ops: {
    legacy_import: legacyImport,
    source: sourceOps({ whatsapp: whatsapp() }),
    // `subscriber:whatsapp.<handler>`.
    subscriber: (rest, input, ctx) => handle(rest.slice(rest.indexOf(".") + 1), input, ctx),
  },
});
