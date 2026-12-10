// Retrying an upstream rate limit is the model gateway's (test/flows/sandbox-gateway.test.ts); the recipe only names the real error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rolloutError, stopped } from "../../recipe/proc.ts";
import { endpoint, repoWith, review } from "./native-patch-kit.ts";

const LIMITED = "rate limit exceeded: openai/gpt-6.2-sol is temporarily rate-limited upstream. Please retry shortly";

test("rolloutError reads task_complete's error from the session log", () => {
  const log = [JSON.stringify({ payload: { type: "task_started" } }), JSON.stringify({ payload: { type: "task_complete", error: { message: LIMITED, codex_error_info: "rate_limit_exceeded" } } }), "not json task_complete"].join("\n");
  assert.equal(rolloutError([log]), `${LIMITED} rate_limit_exceeded`);
  assert.equal(rolloutError(["{}"]), "");
  assert.match(stopped({ code: 1, stderr: "", timedOut: false }, rolloutError([log])), /rate limited/);
});

test("a limit that never clears names the engine's own error", { timeout: 240_000 }, async (t) => {
  const { repo, base } = repoWith({ "s.txt": (v) => `s${v}\n` });
  const model = await endpoint([], undefined, undefined, undefined, [], () => true);
  try {
    const r = await review(repo, base, ["s.txt"], model);
    if (!r) return t.skip("codex is not installed and could not be fetched");
    assert.match(String(r.cause ?? r.incomplete), /part 1 of 1 .*rate limited the call: .*429/);
  } finally { model.close(); }
});
