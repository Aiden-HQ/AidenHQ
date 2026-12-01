// A routine declared `after_connect: <connection>` runs once, the first time that connection connects (connection-state.ts):
// it is due at the connect, retried with the same key until Paperclip made its task, then never again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createConnectionState } from "../src/connection-state.ts";

const settle = () => new Promise((r) => setTimeout(r, 20));

test("a routine declared after_connect runs once, retried until it starts", async () => {
  const posts: { id: string; key: string }[] = [];
  const answers = [{ status: 503 }, { status: 200 }];
  const s = createConnectionState({
    db: new DatabaseSync(":memory:"),
    idle: { wait: async () => ({}) as never }, wakes: { open: () => {} }, queue: () => {},
    issue: async () => undefined, comments: async () => [], agentName: async () => "Aiden", label: (m) => m,
    connections: () => ({ google_workspace: { module: "google" }, slack: { module: "slack" } }) as never,
    grants: () => ({}), boardUrl: () => "http://board.example",
    afterConnect: () => ({ "r-brief": "google_workspace" }),
    run: async (id, key) => { posts.push({ id, key }); return answers.shift() ?? { status: 200, issue: "i-2" }; },
  });
  s.ok("slack");
  await settle();
  assert.equal(posts.length, 0); // another connection connecting runs nothing

  s.ok("google_workspace"); // 503: not started, still due
  await settle();
  s.ok("google_workspace", { fullOnly: true }); // a self-heal is no connect
  await settle();
  assert.equal(posts.length, 1);
  s.ok("google_workspace"); // 200 without a task (paused routine, same key): Paperclip answered, so it is done
  await settle();
  assert.deepEqual(posts, [{ id: "r-brief", key: "after_connect:r-brief" }, { id: "r-brief", key: "after_connect:r-brief" }]);

  s.ok("google_workspace");
  s.tick();
  await settle();
  assert.equal(posts.length, 2); // done: nothing more, on a connect or on the hourly tend
});

test("a first run that failed is retried by the tend, with the same key", async () => {
  const posts: string[] = [];
  let up = false;
  const s = createConnectionState({
    db: new DatabaseSync(":memory:"),
    idle: { wait: async () => ({}) as never }, wakes: { open: () => {} }, queue: () => {},
    issue: async () => undefined, comments: async () => [], agentName: async () => "Aiden", label: (m) => m,
    connections: () => ({ google_workspace: { module: "google" } }) as never,
    grants: () => ({}), boardUrl: () => "http://board.example",
    afterConnect: () => ({ "r-brief": "google_workspace" }),
    run: async (_id, key) => { posts.push(key); if (!up) throw new Error("paperclip is down"); return { status: 201, issue: "i-1" }; },
  });
  s.ok("google_workspace");
  await settle();
  up = true;
  s.tick();
  await settle();
  assert.deepEqual(posts, ["after_connect:r-brief", "after_connect:r-brief"]);
});
