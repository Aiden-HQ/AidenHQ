import { expect, test } from "bun:test";
import { runSourceTape } from "../fixtures/http-tape-run.ts";
import { httpTapes, outputSummary } from "../fixtures/vendor-tapes.ts";

// A source that reads vendor HTTP, replayed through the real module host on its recorded vendor answers, when the private tapes
// are here ($AIDENHQ_VENDOR_TAPES): every pass ends clean (a shape the mapper can't read fails it), every recorded request is
// asked for and none is missing, and what it writes equals what the recording wrote.
const tapes = httpTapes();
// Always one test, so the file is never empty: CI's file selection (.github/ci/select.ts) counts the files Bun loads by the tests
// they report, and an empty file made every pull request fall back to running every flow test.
test("every vendor HTTP tape here names its module, source and account", () => {
  for (const t of tapes) expect([t.meta.module, t.meta.source, t.meta.account].every(Boolean)).toBe(true);
});
const at = (m: string) => new URL(`../../modules/${m}`, import.meta.url).pathname;
for (const t of tapes) {
  test(`replays ${t.meta.source}'s recorded vendor tape ${t.meta.now}`, async () => {
    const r = await runSourceTape({ dir: at(t.meta.module), requires: t.meta.requires.map(at), source: t.meta.source, account: t.meta.account, tape: { replay: t.tape }, now: new Date(t.meta.now), settings: t.meta.settings, passes: t.meta.passes, gapMs: t.meta.gapMs, timeoutMs: 120_000 });
    const s = outputSummary(r.output);
    expect(s.events.distinct).toBe(s.events.count);
    expect(r.missed).toEqual([]);
    expect(r.unused).toEqual([]);
    expect(s).toEqual(t.meta.summary);
    if (Object.keys(t.meta.kinds).length) expect(r.kinds).toEqual(t.meta.kinds);
    if (process.env.TAPE_KINDS) console.log(JSON.stringify(r.kinds));
  }, 600_000);
}
