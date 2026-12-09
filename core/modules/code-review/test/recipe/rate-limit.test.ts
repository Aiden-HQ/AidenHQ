// An upstream rate limit waits and retries the part instead of failing the review; the real error shows when it never clears.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { LIMIT_CAP_MS, limitWait, pause, rolloutError, stopped, untilNotLimited, upstreamLimit } from "../../recipe/proc.ts";
import { endpoint, repoWith, review } from "./native-patch-kit.ts";

const realSleep = pause.sleep, realRandom = pause.random;
afterEach(() => { pause.sleep = realSleep; pause.random = realRandom; });

const LIMITED = "rate limit exceeded: openai/gpt-6.2-sol is temporarily rate-limited upstream. Please retry shortly";

test("upstreamLimit tells the provider's limit from our spend cap, and reads a retry-after", () => {
  assert.deepEqual(upstreamLimit(`${LIMITED} rate_limit_exceeded`), {});
  assert.deepEqual(upstreamLimit("error event: 429 Too Many Requests, retry after 12 seconds"), { after: 12_000 });
  assert.deepEqual(upstreamLimit("rate limited, retry-after: 2m"), { after: 120_000 });
  assert.equal(upstreamLimit("402: {\"type\":\"cap_reached\"} rate_limit_exceeded"), undefined);
  assert.equal(upstreamLimit("the patch is wrong"), undefined);
});

test("rolloutError reads task_complete's error from the session log", () => {
  const log = [JSON.stringify({ payload: { type: "task_started" } }), JSON.stringify({ payload: { type: "task_complete", error: { message: LIMITED, codex_error_info: "rate_limit_exceeded" } } }), "not json task_complete"].join("\n");
  assert.equal(rolloutError([log]), `${LIMITED} rate_limit_exceeded`);
  assert.equal(rolloutError(["{}"]), "");
  assert.match(stopped({ code: 1, stderr: "", timedOut: false }, rolloutError([log])), /rate limited/);
});

test("the wait honours a retry-after, else doubles from 15 s with jitter, capped", () => {
  pause.random = () => 1;
  assert.equal(limitWait(0), 15_000);
  assert.equal(limitWait(2), 60_000);
  assert.equal(limitWait(20), LIMIT_CAP_MS);
  assert.equal(limitWait(0, 7000), 9000);
  assert.equal(limitWait(0, 300_000), 302_000, "a wait the provider asked for isn't cut short");
  pause.random = () => 0;
  assert.equal(limitWait(0), 7500);
});

test("untilNotLimited retries a limited attempt after the wait, and stops waiting when the deadline has no room", async () => {
  const waits: number[] = [];
  pause.sleep = async (ms) => void waits.push(ms);
  let n = 0;
  const r = await untilNotLimited(async () => ++n, (x) => (x < 3 ? { after: 1000 } : undefined), Date.now() + 3_600_000);
  assert.equal(r, 3);
  assert.equal(waits.length, 2);
  n = 0;
  waits.length = 0;
  assert.equal(await untilNotLimited(async () => ++n, () => ({}), Date.now() + 10_000), 1, "no room to wait: the limit stands");
  assert.deepEqual(waits, []);
});

test("codex-native waits out an upstream 429 and the part completes", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "s.txt": (v) => `s${v}\n` });
  const waits: number[] = [];
  pause.sleep = async (ms) => void waits.push(ms);
  // Every request before the first wait hits the limit (codex retries a 429 itself a few times); the retry's go through.
  const model = await endpoint([], undefined, undefined, undefined, [], () => waits.length === 0);
  try {
    const r = await review(repo, base, ["s.txt"], model);
    if (!r) return t.skip("codex is not installed and could not be fetched");
    assert.equal(waits.length, 1, "waited once");
    assert.equal(r.incomplete, undefined, String(r.incomplete));
    assert.equal(JSON.parse(r.message).findings.length, 0);
  } finally { model.close(); }
});

test("a limit that never clears names the engine's own error", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "s.txt": (v) => `s${v}\n` });
  pause.sleep = async () => {};
  const model = await endpoint([], undefined, undefined, undefined, [], () => true);
  try {
    // Each retry doubles the wait, so the 3-minute allowance runs out of room after a few quick tries (the sleep is a no-op).
    const r = await review(repo, base, ["s.txt"], model);
    if (!r) return t.skip("codex is not installed and could not be fetched");
    assert.match(String(r.cause ?? r.incomplete), /part 1 of 1 .*rate limited the call: .*429/);
  } finally { model.close(); }
});
