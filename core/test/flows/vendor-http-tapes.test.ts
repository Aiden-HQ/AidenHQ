import { expect, test } from "bun:test";
import { runPorted } from "../fixtures/ported-run.ts";
import { httpTapes, outputSummary } from "../fixtures/vendor-tapes.ts";

// A source that reads vendor HTTP, replayed through the real module host on its recorded vendor answers, when the private tapes
// are here ($AIDENHQ_VENDOR_TAPES): every pass ends clean (a shape the mapper can't read fails it), every recorded request is
// asked for and none is missing, and what it writes equals what the recording wrote.
const tapes = httpTapes();
const at = (m: string) => new URL(`../../modules/${m}`, import.meta.url).pathname;
for (const t of tapes) {
  test(`replays ${t.meta.source}'s recorded vendor tape ${t.meta.now}`, async () => {
    const r = await runPorted({ dir: at(t.meta.module), requires: t.meta.requires.map(at), source: t.meta.source, account: t.meta.account, tape: { replay: t.tape }, now: new Date(t.meta.now), settings: t.meta.settings, passes: t.meta.passes, gapMs: t.meta.gapMs, timeoutMs: 120_000 });
    const s = outputSummary(r.output);
    expect(s.events.distinct).toBe(s.events.count);
    expect(r.missed).toEqual([]);
    expect(r.unused).toEqual([]);
    expect(s).toEqual(t.meta.summary);
    if (Object.keys(t.meta.kinds).length) expect(r.kinds).toEqual(t.meta.kinds);
    if (process.env.TAPE_KINDS) console.log(JSON.stringify(r.kinds));
  }, 600_000);
}
test.skipIf(tapes.length > 0)("no recorded vendor HTTP tapes here", () => undefined);
