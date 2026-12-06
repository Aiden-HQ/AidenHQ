import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { microsoftSource } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ microsoft: microsoftSource({ now: () => new Date() }) }) } });
