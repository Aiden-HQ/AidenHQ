import { fence } from "@aidenhq/core-sdk/fence";
import { cap, TOOL_RESULT_MAX } from "../kinds/index.ts";
import type { ToolResult } from "../writes/index.ts";
import { fitResult } from "./fit.ts";

// How a tool's result reads to a model, below the loop and the sandbox so both render alike without loading each other.
export { fitResult, fitText } from "./fit.ts";

/** A tool's result as the model reads it: capped, fenced when the tool's output is untrusted, errors typed. */
export function resultText(r: ToolResult, tool: { connection: string; tool: string; fenced: boolean }): string {
  switch (r.kind) {
    case "ok": {
      const text = fitResult(r.result, TOOL_RESULT_MAX);
      return tool.fenced ? fence(text, `${tool.connection}.${tool.tool}`) : text;
    }
    case "refused":
      // The code is the core's; the detail may be a module's words, fenced like the tool's results.
      return tool.fenced ? `error: ${r.code}:\n${fence(cap(r.why, 2_000), `${tool.connection}.${tool.tool}`)}` : `error: ${r.code}: ${r.why}`;
    case "failed":
      // A vendor's failure text is the vendor's, fenced like its result.
      return tool.fenced ? `error: failed:\n${fence(cap(r.error, 2_000), `${tool.connection}.${tool.tool}`)}` : `error: failed: ${cap(r.error, 2_000)}`;
    case "unknown":
      return "error: delivery_unknown: the vendor may or may not have acted; it is not retried";
    default: {
      const never: never = r;
      return never;
    }
  }
}
