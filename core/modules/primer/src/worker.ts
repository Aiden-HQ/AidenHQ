import { callNow, defineModule, sourceOps } from "@aidenhq/core-sdk";
import { primerSource } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ primer: primerSource({ now: callNow }) }) } });
