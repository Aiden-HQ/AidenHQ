import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { linear } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ linear: linear() }) } });
