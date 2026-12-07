import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { whatsapp } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ whatsapp: whatsapp() }) } });
