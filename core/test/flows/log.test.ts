import assert from "node:assert/strict";
import { test } from "node:test";
import { log } from "../../src/kinds/index.ts";
import { steps } from "../../src/proc/index.ts";

// The kernel's one log call: `component: message`, secrets masked in the message and in string and error fields.
test("a log line keeps its component prefix and masks a credential in its message, a string field and an error", () => {
  const seen: unknown[][] = [];
  const was = { info: console.info, warn: console.warn, error: console.error };
  console.info = (...a: unknown[]) => void seen.push(["info", ...a]);
  console.warn = (...a: unknown[]) => void seen.push(["warn", ...a]);
  console.error = (...a: unknown[]) => void seen.push(["error", ...a]);
  // Built from parts, so this file holds no key-shaped literal.
  const secret = `sk-or-${"v1"}-${"0123456789abcdef".repeat(4)}`;
  try {
    log("info", "sources", "pass done");
    log("warn", "sandbox", `a call with ${secret} failed`, `Bearer ${secret}`);
    log("error", "kernel", "the model catalog is not reachable yet", new Error(`rejected ${secret}`));
  } finally {
    Object.assign(console, was);
  }
  assert.deepEqual(seen[0], ["info", "sources: pass done"]);
  for (const line of seen.slice(1)) assert.equal(JSON.stringify(line).includes(secret), false, JSON.stringify(line));
  assert.match(String(seen[1]?.[1]), /^sandbox: a call with /);
  assert.match(String(seen[2]?.[1]), /^kernel: the model catalog is not reachable yet$/);
  assert.match(String(seen[2]?.[2]), /^Error: rejected /);
});

test("a log line names an error's code and cause, and leaves out a field named for a credential, nested or not", () => {
  const seen: unknown[][] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void seen.push(a);
  try {
    log("error", "updater", "the poll failed", new Error("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8447"), { code: "ECONNREFUSED" }) }));
    log("error", "modhost", "a vendor answered", { status: 401, access_token: "opaque-value", body: { refresh_token: "another", detail: "denied" } });
  } finally {
    console.error = was;
  }
  assert.match(String(seen[0]?.[1]), /fetch failed[\s\S]*caused by: [\s\S]*ECONNREFUSED[\s\S]*\[code ECONNREFUSED\]/);
  assert.deepEqual(seen[1]?.[1], { status: 401, access_token: "[masked]", body: { refresh_token: "[masked]", detail: "denied" } });
});

test("a logged error's message is cut, however long", () => {
  const seen: unknown[][] = [];
  const was = console.error;
  console.error = (...a: unknown[]) => void seen.push(a);
  try {
    log("error", "sources", "the pass failed", new Error("a page of a vendor's answer ".repeat(1000)));
    // A thrown value that is no Error is cut too.
    log("error", "sources", "the pass failed", "a page of a vendor's answer ".repeat(1000));
  } finally {
    console.error = was;
  }
  // The message is cut; the stack still says where.
  assert.ok(String(seen[0]?.[1]).length <= 4000);
  assert.match(String(seen[0]?.[1]), /\n {4}at /);
  assert.equal(String(seen[1]?.[1]).length, 2000);
});

// Steps run every second: a line for each quick success would crowd everything else out of the journal.
test("a step is logged only when it is slow or fails", async () => {
  const said: string[] = [];
  const was = { info: console.info, warn: console.warn, now: performance.now };
  console.info = console.warn = (line: unknown) => void said.push(String(line));
  let clock = 0;
  performance.now = () => clock;
  try {
    const step = steps("t");
    await step("quick", 60_000, async () => void (clock += 999));
    await step("slow", 60_000, async () => void (clock += 1_000));
    await step("broken", 60_000, async () => {
      throw new Error("no");
    });
  } finally {
    Object.assign(console, { info: was.info, warn: was.warn });
    performance.now = was.now;
  }
  assert.deepEqual(said.map((l) => JSON.parse(l)).map((l) => [l.step, l.outcome]), [["slow", "ok"], ["broken", "failed"]]);
});
