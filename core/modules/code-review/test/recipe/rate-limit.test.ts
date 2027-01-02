// Retrying an upstream rate limit is the model gateway's (test/flows/gateway-model.test.ts); the recipe only names the real error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rolloutError, stopped } from "../../recipe/proc.ts";

const LIMITED = "rate limit exceeded: openai/gpt-6.2-sol is temporarily rate-limited upstream. Please retry shortly";

test("rolloutError reads task_complete's error from the session log", () => {
  const log = [JSON.stringify({ payload: { type: "task_started" } }), JSON.stringify({ payload: { type: "task_complete", error: { message: LIMITED, codex_error_info: "rate_limit_exceeded" } } }), "not json task_complete"].join("\n");
  assert.equal(rolloutError([log]), `${LIMITED} rate_limit_exceeded`);
  assert.equal(rolloutError(["{}"]), "");
  assert.match(stopped({ code: 1, stderr: "", timedOut: false }, rolloutError([log])), /rate limited/);
});
