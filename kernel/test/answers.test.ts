// The answer claim (answers.ts): once per open owner wait, never for a replaced one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createAnswers } from "../src/answers.ts";

const SINCE = "2026-11-24T10:00:00.000Z";
const owner = { who: "owner", why: "owner_wait", ref: "wait:t1", since: SINCE };
function setup(row = { task: "t1", wait_since: SINCE, attention: [owner] }) {
  const s = { row: row as { task: string; wait_since?: string; attention: unknown[] } | undefined, at: 0 };
  return { s, answers: createAnswers({ db: new DatabaseSync(":memory:"), states: { read: () => ({ tasks: s.row ? [s.row] : [] }) } as never, now: () => s.at }) };
}

test("claim succeeds once for the open owner wait", () => {
  const { answers } = setup();
  assert.equal(answers.claim("t1", SINCE, "board"), "ok");
  assert.equal(answers.claim("t1", SINCE, "telegram"), "taken");
});

test("claim refuses a stale wait", () => {
  const { s, answers } = setup();
  assert.equal(answers.claim("t1", "2026-11-24T09:00:00.000Z", "board"), "stale");
  s.row = { task: "t1", attention: [] };
  assert.equal(answers.claim("t1", SINCE, "board"), "stale");
});

test("release lets the same wait be claimed again", () => {
  const { answers } = setup();
  assert.equal(answers.claim("t1", SINCE, "board"), "ok");
  answers.release("t1", SINCE, "telegram");
  assert.equal(answers.claim("t1", SINCE, "telegram"), "taken");
  answers.release("t1", SINCE, "board");
  assert.equal(answers.claim("t1", SINCE, "board"), "ok");
});

test("a claim that never produced an answer expires, so the wait can be answered again", () => {
  const { s, answers } = setup();
  assert.equal(answers.claim("t1", SINCE, "board"), "ok");
  s.at = 30_000;
  assert.equal(answers.claim("t1", SINCE, "telegram"), "taken");
  s.at = 61_000;
  assert.equal(answers.claim("t1", SINCE, "telegram"), "ok");
});

test("a retry of the delivery that holds the claim resumes it; another delivery is still taken", () => {
  const { s, answers } = setup();
  assert.equal(answers.claim("t1", SINCE, "telegram", "update-7"), "ok");
  // The service restarted after the claim, before it answered, and Telegram sends the same update again.
  assert.equal(answers.claim("t1", SINCE, "telegram", "update-7"), "ok");
  // Another update, or the same update while another holds the wait, is taken.
  assert.equal(answers.claim("t1", SINCE, "telegram", "update-8"), "taken");
  assert.equal(answers.claim("t1", SINCE, "board"), "taken");
  // A release names the delivery: only its own claim goes back.
  answers.release("t1", SINCE, "telegram", "update-8");
  assert.equal(answers.claim("t1", SINCE, "telegram", "update-8"), "taken");
  answers.release("t1", SINCE, "telegram", "update-7");
  assert.equal(answers.claim("t1", SINCE, "telegram", "update-8"), "ok");
  // Past the lease the retry is a fresh claim (the first one is gone).
  s.at = 61_000;
  assert.equal(answers.claim("t1", SINCE, "telegram", "update-9"), "ok");
});

test("without a delivery, the same caller's second claim is taken", () => {
  const { answers } = setup();
  assert.equal(answers.claim("t1", SINCE, "board"), "ok");
  // A double-click, or two tabs: the same caller is not a delivery, so a second claim must not answer the wait again.
  assert.equal(answers.claim("t1", SINCE, "board"), "taken");
  assert.equal(answers.claim("t1", SINCE, "board"), "taken");
  // Releasing its own claim lets it claim again (the answer failed and was given back).
  answers.release("t1", SINCE, "board");
  assert.equal(answers.claim("t1", SINCE, "board"), "ok");
});
