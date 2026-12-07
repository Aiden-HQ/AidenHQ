import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { hubspot } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ hubspot: hubspot() }) } });
