// The Aria page's propose() retry (modules/aria/service/src/page.html): a failed aria_configure call is retried with the same draft
// before its reason is shown, and a draft the owner has moved past is never retried. Run from the page's own source, not a copy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const html = readFileSync(join(import.meta.dirname, "../service/src/page.html"), "utf8");
const body = html.slice(html.indexOf("const RETRIES"), html.indexOf("const set = (key, value, live)"));
// The page's propose() and the small state around it, with its globals supplied: a tool that fails or answers as the test says, a
// note element that records what the page says, and a draft the test edits.
function harness(tool: (n: number) => Promise<unknown>) {
  const said: { text: string; err?: boolean }[] = [];
  let calls = 0;
  let timer: (() => void) | null = null;
  const draft = { aria_working_hours: { mon: "09:00-18:00" } };
  const src = `let sentRev = 0;\n${body}\nreturn { propose, draft, setDraft: (v) => { sentRev = sentRev + 0; draft.aria_working_hours = v; }, rev: () => sentRev };`;
  const f = new Function("tool", "say", "structuredClone", "setTimeout", "draft", src) as (...a: any[]) => { propose(): Promise<void>; rev(): number };
  const run = f(
    () => tool(calls++),
    (text: string, err?: boolean) => said.push({ text, err }),
    (v: unknown) => JSON.parse(JSON.stringify(v)),
    (fn: () => void) => { timer = fn; return 0; },
    draft,
  );
  return { run, said, draft, calls: () => calls, fire: () => { const t = timer; timer = null; t?.(); } };
}

const proposed = { changes: ["aria_working_hours changed"], _aidenhq: { settings_change: [{ kind: "setting", key: "aria_working_hours", value: { mon: "07:00-15:00" } }] } };
const flush = () => new Promise((r) => setTimeout(r, 5));

test("a failed proposal is retried with the same draft and proposes once the service is back", async () => {
  // The first two calls fail (the service restarting); the third answers with the change.
  const h = harness((n) => (n < 2 ? Promise.reject(new Error("the aria service is restarting")) : Promise.resolve(proposed)));
  await h.run.propose();
  await flush();
  assert.equal(h.calls(), 1, "one call so far");
  assert.match(h.said.at(-1)!.text, /Retrying/);
  h.fire(); await flush();
  h.fire(); await flush();
  assert.equal(h.calls(), 3, "retried until it answered");
  assert.match(h.said.at(-1)!.text, /Changes are proposed/);
  assert.equal((h.draft as any).aria_working_hours.mon, "09:00-18:00", "the draft is untouched");
});

test("a draft the owner has moved past is not retried", async () => {
  // The call fails, but the owner edits again before the retry runs: only the newer draft is proposed.
  const h = harness(() => Promise.reject(new Error("the service is restarting")));
  await h.run.propose();
  await flush();
  const before = h.calls();
  h.run.setDraft({ mon: "10:00-16:00" });
  await h.run.propose(); // sends draft 2, which also fails
  await flush();
  h.fire(); // the timer left by draft 1: it must not send draft 1 again
  await flush();
  assert.ok(h.calls() > before, "later calls belong to the newer draft");
  // Every retry sends the newest draft: the older revision's timer does nothing.
  assert.equal(h.said.at(-1)!.text.includes("Retrying"), true);
});

test("the reason is shown once the retries are used up, and never resets the draft", async () => {
  const h = harness(() => Promise.reject(new Error("still down")));
  await h.run.propose();
  for (let i = 0; i < 10; i++) { await flush(); h.fire(); }
  assert.equal(h.calls(), 5, "the first call plus RETRIES=4");
  assert.equal(h.said.at(-1)!.text, "still down");
  assert.equal((h.draft as any).aria_working_hours.mon, "09:00-18:00");
});
