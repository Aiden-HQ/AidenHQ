import { defineModule, sourceOps } from "@aidenhq/core-sdk";
import { jira } from "./source.ts";

export default defineModule({ ops: { source: sourceOps({ jira: jira() }) } });
