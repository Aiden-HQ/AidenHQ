import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedIn } from "../src/live-mode.ts";

test("live mode: read is GET/HEAD only; test-write refuses DELETE and destructive paths except a feedback send; any allows all", () => {
  assert.equal(allowedIn("read", "GET", "/api/x"), true);
  assert.equal(allowedIn("read", "POST", "/api/x"), false);
  assert.equal(allowedIn("read", "GET", "/socket", true), false);
  assert.equal(allowedIn("test-write", "POST", "/api/notes"), true);
  assert.equal(allowedIn("test-write", "GET", "/assets/payload.js"), true);
  assert.equal(allowedIn("test-write", "OPTIONS", "/api/checkout"), true);
  assert.equal(allowedIn("test-write", "POST", "/api/checkout"), false);
  assert.equal(allowedIn("test-write", "DELETE", "/api/notes/1"), false);
  assert.equal(allowedIn("test-write", "POST", "/api/feedback/send"), true);
  assert.equal(allowedIn("test-write", "POST", "/api/feedback/1/delete"), false);
  assert.equal(allowedIn("test-write", "POST", "/api/%E0%A4%A"), false);
  assert.equal(allowedIn("any", "DELETE", "/api/everything"), true);
});
