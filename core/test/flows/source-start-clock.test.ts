import { expect, test } from "bun:test";
import { hubspot } from "../../modules/hubspot/src/source.ts";
import { jira } from "../../modules/jira/src/source.ts";
import { linear } from "../../modules/linear/src/source.ts";

// A time source's first cursor is the kernel's `now` (the scope's `live_since`), never the worker's later clock: an item
// landing between the two is news, and a later baseline would put it behind the cursor and drop its event.
const KERNEL = new Date("2026-12-07T01:00:00.000Z");
const WORKER = new Date("2026-12-07T03:00:00.000Z");
const LATER = () => WORKER;
const at = (now: Date | undefined) => ({ account: "acct", scope: "issues", ...(now === undefined ? {} : { now }) });

for (const [name, impl] of [
  ["linear", linear(LATER)],
  ["jira", jira({ now: LATER })],
  ["hubspot", hubspot({ now: LATER })],
] as const) {
  test(`${name} starts from the kernel's now, and its own clock only without one`, async () => {
    expect(await impl.start(at(KERNEL), "now", {} as never)).toEqual({ kind: "time", high: KERNEL.toISOString() });
    expect(await impl.start(at(undefined), "now", {} as never)).toEqual({ kind: "time", high: WORKER.toISOString() });
  });
}
