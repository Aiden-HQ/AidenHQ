import { callNow, defineModule, sourceOps, z, type HostApi, type ModuleDef } from "@aidenhq/core-sdk";
import { client, GRAPH, type Api } from "./graph.ts";
import { reads, type Read } from "./reads.ts";
import { microsoftSource } from "./source.ts";
import { writes, type Write } from "./writes.ts";

// The microsoft module's code: every tool of the `microsoft_365` connection, and the Microsoft source the runner polls
// for Outlook mail and OneDrive. A read runs here with the invocation's own credential; a write is a plan the kernel
// checks and sends.

export const CONNECTION = "microsoft_365";

export function microsoft(api: Api): ModuleDef {
  const describe = (t: Read | Write) => ({ description: t.description, input_schema: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }) });
  return defineModule({
    // The source reads Graph through the invoke's host `http.fetch`; the kernel owns cursors, repair and the store.
    ops: { source: sourceOps({ microsoft: microsoftSource({ now: callNow }) }) },
    tools: { [CONNECTION]: Object.fromEntries(Object.entries(reads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => t.run(input, client(ctx, api))])) },
    plans: { [CONNECTION]: Object.fromEntries(Object.entries(writes).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => t.plan(input, client(ctx, api))])) },
    hooks: { tools: () => ({ [CONNECTION]: Object.fromEntries([...Object.entries(reads), ...Object.entries(writes)].map(([name, t]) => [name, describe(t)])) }) },
  });
}

export default microsoft(GRAPH);
