import { defineModule } from "@aidenhq/core-sdk";
import { checkCall, QueryRefused, truncateResult } from "./policy.ts";

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ClickHouse's hooks: every query is held to one read statement inside the database before it leaves, and long answers
// are cut.
export default defineModule({
  hooks: {
    args: (input) => {
      if (!isMap(input) || typeof input.tool !== "string") return {};
      try {
        return { args: checkCall(input.tool, isMap(input.args) ? input.args : {}) };
      } catch (err) {
        if (err instanceof QueryRefused) return { refuse: `Query refused by AidenHQ: ${err.message}. Queries are read-only and stay inside the database.` };
        throw err;
      }
    },
    result: (input) => (isMap(input) ? { result: truncateResult(input.result) } : {}),
  },
});
