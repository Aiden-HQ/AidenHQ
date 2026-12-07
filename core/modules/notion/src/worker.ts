import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { notion } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ notion: notion() }) } });
