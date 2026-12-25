import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { telegram } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ telegram: telegram() }) } });
