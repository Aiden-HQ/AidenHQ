import { defineModule, z } from "@aidenhq/core-sdk";
import { boxOp } from "./box.ts";
import legacyImport from "./legacy-import.ts";
import page from "./page.html" with { type: "text" };
import { handle } from "./subscriber.ts";
import { DESCRIPTIONS, designTools, Inputs, validate } from "./tools.ts";

const schemas: Record<string, z.ZodType> = Inputs;
const declared = Object.fromEntries(Object.entries(DESCRIPTIONS).map(([name, description]) => [name, { description, input_schema: z.toJSONSchema(schemas[name] ?? z.object({}), { io: "input", unrepresentable: "any" }) }]));

export default defineModule({
  tools: { design: designTools },
  hooks: { tools: () => ({ design: declared }), validate },
  ops: {
    legacy_import: legacyImport,
    // `page:ui-testing`, the board's page as an MCP Apps resource (the frame inlines the shared page kit at its markers).
    page: (rest) => {
      if (rest !== "ui-testing") throw new Error(`design has no page ${rest}`);
      return { contents: [{ uri: "ui://design/page", mimeType: "text/html;profile=mcp-app", text: page }] };
    },
    // `subscriber:design.<handler>`, the handler each `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("design.") ? rest.slice("design.".length) : rest, input, ctx),
    // `box:<op>`, asked by a pass's coding session through the kernel (runtime/box-ops.ts).
    box: (rest, input, ctx) => boxOp(rest, input, ctx),
  },
});
