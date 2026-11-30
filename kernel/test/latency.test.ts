// First-reply latency (latency.ts): one row per owner message, read from the wake that started the job and the reply that
// answered it. Only the owner's own comments are sampled: an agent's or a module's comment starts a job too, and counting it
// would skew the task percentiles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openFacts } from "../src/facts.ts";
import { createLatency } from "../src/latency.ts";

const db = () => {
  const d = new DatabaseSync(":memory:");
  d.exec("CREATE TABLE wakes (key TEXT PRIMARY KEY, task TEXT NOT NULL, agent TEXT NOT NULL, cause TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'open', claimed_by TEXT, job TEXT UNIQUE, until INTEGER)");
  return d;
};

test("jobReplied samples only the owner's comment; an agent's or a module's comment is not a row", () => {
  const d = db();
  const facts = openFacts(d);
  const latency = createLatency(d, () => {}, facts);
  const at = 1_700_000_000_000;
  // Three jobs on one task, each started by a comment wake: the owner's, an agent's and a module's.
  d.prepare("INSERT INTO wakes (key, task, agent, cause, at, job) VALUES ('comment:c1', 't1', 'eng', 'comment', ?, 'j1'), ('comment:c2', 't1', 'eng', 'comment', ?, 'j2'), ('comment:c3', 't1', 'eng', 'comment', ?, 'j3')").run(at, at + 1, at + 2);
  facts.record({ type: "task.commented", subject: "task:t1", version: "c1", at: new Date(at).toISOString(), actor: "account:u1", task: "t1", data: { kind: "comment" } });
  facts.record({ type: "task.commented", subject: "task:t1", version: "c2", at: new Date(at + 1).toISOString(), actor: "agent:eng", task: "t1", data: { kind: "comment" } });
  facts.record({ type: "task.commented", subject: "task:t1", version: "c3", at: new Date(at + 2).toISOString(), actor: "module:ship", task: "t1", data: { kind: "comment" } });
  latency.jobReplied("j1", "t1", at + 10_000);
  latency.jobReplied("j2", "t1", at + 10_000);
  latency.jobReplied("j3", "t1", at + 10_000);
  const rows = d.prepare("SELECT id, via, task, owner_at, reply_at FROM reply_latency").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ id: "comment:c1", via: "task", task: "t1", owner_at: at, reply_at: at + 10_000 }]);
});

test("a comment with no fact yet is left out rather than guessed", () => {
  const d = db();
  const facts = openFacts(d);
  const latency = createLatency(d, () => {}, facts);
  d.prepare("INSERT INTO wakes (key, task, agent, cause, at, job) VALUES ('comment:c9', 't1', 'eng', 'comment', ?, 'j9')").run(1_700_000_000_000);
  latency.jobReplied("j9", "t1", 1_700_000_010_000);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM reply_latency").get().n, 0);
});

test("a reply with no comment wake is not sampled", () => {
  const d = db();
  const facts = openFacts(d);
  const latency = createLatency(d, () => {}, facts);
  d.prepare("INSERT INTO wakes (key, task, agent, cause, at, job) VALUES ('assigned:t1', 't1', 'eng', 'assigned', ?, 'j1')").run(1_700_000_000_000);
  latency.jobReplied("j1", "t1", 1_700_000_010_000);
  assert.equal(d.prepare("SELECT COUNT(*) n FROM reply_latency").get().n, 0);
});
