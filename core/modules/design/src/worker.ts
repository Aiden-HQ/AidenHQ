import { defineModule, z } from "@aidenhq/core-sdk";
import { boxOp } from "./box.ts";
import { handle } from "./subscriber.ts";
import { DESCRIPTIONS, designTools, Inputs, validate } from "./tools.ts";

const schemas: Record<string, z.ZodType> = Inputs;
const declared = Object.fromEntries(Object.entries(DESCRIPTIONS).map(([name, description]) => [name, { description, input_schema: z.toJSONSchema(schemas[name] ?? z.object({}), { io: "input", unrepresentable: "any" }) }]));

export default defineModule({
  tools: { design: designTools },
  hooks: { tools: () => ({ design: declared }), validate },
  ops: {
    // `subscriber:design.<handler>`, the handler each `subscribes` entry names.
    subscriber: (rest, input, ctx) => handle(rest.startsWith("design.") ? rest.slice("design.".length) : rest, input, ctx),
    // `box:<op>`, asked by a pass's coding session through the kernel (runtime/box-ops.ts).
    box: (rest, input, ctx) => boxOp(rest, input, ctx),
  },
});
