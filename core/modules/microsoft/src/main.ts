import { authNeedOf, callNow, defineModule, describeTool, isRefused, sourceOps, type HostApi, type ModuleDef } from "@aidenhq/core-sdk";
import { permanentHttpStatus } from "@aidenhq/core-sdk/official";
import { client, GRAPH, GraphError, Refused, throttled, type Api } from "./graph.ts";
import { reads } from "./reads.ts";
import { microsoftSource } from "./source.ts";
import { writes } from "./writes.ts";

// The microsoft module's code: every tool of the `microsoft_365` connection, and the Microsoft source the runner polls
// for Outlook mail and OneDrive. A read runs here with the invocation's own credential; a write is a plan the kernel
// checks and sends.

export const CONNECTION = "microsoft_365";

export function microsoft(api: Api): ModuleDef {
  // A plan reads Graph before the kernel checks and sends it: a permanent Graph refusal (or a lapsed sign-in) is the
  // module's own refusal, so a subscription records it instead of retrying the same batch forever.
  const refusalOf = (err: unknown): Refused | undefined => {
    if (isRefused(err)) return err;
    if (err instanceof GraphError && permanentHttpStatus(err.status) && !throttled(err)) return new Refused(err.message);
    const need = authNeedOf(err);
    return need ? new Refused(need.message) : undefined;
  };
  return defineModule({
    // The source reads Graph through the invoke's host `http.fetch`; the kernel owns cursors, repair and the store.
    ops: { source: sourceOps({ microsoft: microsoftSource({ now: callNow, api }) }) },
    tools: { [CONNECTION]: Object.fromEntries(Object.entries(reads).map(([name, t]) => [name, (input: unknown, ctx: HostApi) => t.run(input, client(ctx, api))])) },
    plans: {
      [CONNECTION]: Object.fromEntries(
        Object.entries(writes).map(([name, t]) => [
          name,
          async (input: unknown, ctx: HostApi) => {
            try {
              return await t.plan(input, client(ctx, api));
            } catch (err) {
              throw refusalOf(err) ?? err;
            }
          },
        ]),
      ),
    },
    hooks: { tools: () => ({ [CONNECTION]: Object.fromEntries([...Object.entries(reads), ...Object.entries(writes)].map(([name, t]) => [name, describeTool(t)])) }) },
  });
}

export default microsoft(GRAPH);
