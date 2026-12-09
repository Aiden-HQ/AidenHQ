import { defineModule } from "@aidenhq/core-sdk";
import legacyImport from "./legacy-import.ts";
import { gradingLine, gradingRecord, onUnfinished } from "./tools.ts";

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

export default defineModule({
  tools: { grading: { grading_line: gradingLine, grading_record: gradingRecord } },
  ops: {
    legacy_import: legacyImport,
    // `subscriber:grading.<handler>`, the handler the `subscribes` entry names.
    subscriber: (rest, input, ctx) => {
      if (rest !== "grading.on_unfinished" && rest !== "on_unfinished") throw new Error(`grading has no subscriber ${rest}`);
      return onUnfinished(input, ctx);
    },
  },
  hooks: {
    tools: () => ({
      grading: {
        grading_line: { description: "The grade of one task by its number: its verdict, the sentence it rests on and when it was made, or null when it has none.", input_schema: obj({ task: { type: "integer", minimum: 1 } }, ["task"]) },
        grading_record: { description: "Record the grade of one closed task, once: `met` or `unmet` with one sentence. A second call for the same task changes nothing.", input_schema: obj({ task: { type: "integer", minimum: 1 }, verdict: { enum: ["met", "unmet"] }, reason: { type: "string", maxLength: 500 } }, ["task", "verdict", "reason"]) },
      },
    }),
  },
});
