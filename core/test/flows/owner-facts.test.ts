import { afterEach, expect, test } from "bun:test";
import { kernelFacts } from "../../src/lifecycle/index.ts";
import { fitText, resultText } from "../../src/tool-text/index.ts";
import { close } from "../../src/work/index.ts";
import { answer, calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";

// What the owner reads: the owner's name and clock in every prompt, tool answers cut at whole rows, and published text that
// names a closed task as open sent back to the agent.

const repos = { agentsOrgs: () => ["local"], productRepo: () => undefined, instanceRepo: () => undefined };

test("the facts every prompt carries are the owner's saved name, timezone and time format, read at each run", () => {
  const saved = new Map<string, unknown>([["owner_name", "Mudit"], ["timezone", "Asia/Dubai"], ["time_format", "24h"]]);
  const facts = kernelFacts((k) => saved.get(k), repos);
  expect(facts()).toMatchObject({ ownerName: "Mudit", timezone: "Asia/Dubai", timeFormat: "24h" });
  saved.set("timezone", "Europe/Paris");
  saved.set("time_format", "12h");
  expect(facts()).toMatchObject({ timezone: "Europe/Paris", timeFormat: "12h" });
  // Nothing saved yet, or a zone the runtime does not know: UTC, never a throw in the prompt.
  saved.clear();
  expect(facts()).toMatchObject({ ownerName: "Owner", timezone: "UTC", timeFormat: "12h" });
  saved.set("timezone", "Not/AZone");
  expect(facts().timezone).toBe("UTC");
});

test("a result over the cap keeps whole rows and says how many were left out", () => {
  // What the model reads of a tool's answer: capped at 16,000 characters.
  const CAP = 16_000;
  const fitResult = (result: unknown) => resultText({ kind: "ok", result }, { connection: "calendar", tool: "events", fenced: false });
  const events = Array.from({ length: 800 }, (_, i) => ({ id: `e${i}`, title: `Meeting number ${i}`, start: "2026-12-09T08:30:00Z" }));
  const text = fitResult(events);
  expect(text.length).toBeLessThanOrEqual(CAP);
  const out = JSON.parse(text) as { items: { id: string }[]; output_truncated: { shown: number; omitted: number; total: number; how: string } };
  expect(out.items.length).toBe(out.output_truncated.shown);
  expect(out.output_truncated).toMatchObject({ total: 800, omitted: 800 - out.items.length });
  expect(out.items.at(-1)?.id).toBe(`e${out.items.length - 1}`);
  expect(out.output_truncated.how).toContain("narrower range");

  // An object with one big list keeps its other fields and the list's whole leading rows.
  const wrapped = JSON.parse(fitResult({ account: "work", events })) as { account: string; events: unknown[]; output_truncated: { shown: number } };
  expect(wrapped.account).toBe("work");
  expect(wrapped.events.length).toBe(wrapped.output_truncated.shown);
  // One row over the cap: its other fields (a cursor) stay whole and the row is said omitted, never cut as text.
  expect(JSON.parse(fitResult({ rows: [{ t: "z".repeat(20_000) }], more: "call again with cursor 1" }))).toMatchObject({ rows: [], more: "call again with cursor 1", output_truncated: { omitted: 1 } });

  // Within the cap nothing changes.
  expect(fitResult(events.slice(0, 2))).toBe(JSON.stringify(events.slice(0, 2)));
});

test("text over the cap is cut after a whole line and counts the lines left out", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const cut = fitText(lines, 300);
  const [kept] = cut.split("\n… (");
  expect(kept?.split("\n").every((l) => /^line \d+ x{20}$/.test(l))).toBe(true);
  expect(cut).toMatch(/\(\d+ more lines omitted of 50; ask again for less/);
});

test("a module tool's result over the cap reaches the agent cut at a row, fenced as data", () => {
  const rows = Array.from({ length: 1_000 }, (_, i) => ({ id: i, title: `Event ${i}` }));
  const text = resultText({ kind: "ok", result: rows }, { connection: "google_workspace", tool: "calendar_list_events", fenced: true });
  expect(text).toContain("output_truncated");
  expect(text).toContain('"id":0');
  expect(text).not.toMatch(/\(cut \d+ chars\)/);
});

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));

test("a notice or an owner task that names a closed task carries its status, and a link to a task opens it on the Board, a guessed Board address included; open tasks and other numbers are left as written", async () => {
  w = await loopWorld();
  const agent = await w.agent("briefer");
  const old = await w.task(agent, { title: "Old decision" });
  await w.settled(old);
  await w.tx((x) => close(x, old, "done", w!.owner));
  const live = await w.task(agent, { title: "Still going" });
  const number = Number((await w.q("select number from core.tasks where id = $1", [old]))[0]?.number);
  const openNumber = Number((await w.q("select number from core.tasks where id = $1", [live]))[0]?.number);
  w.replyAs(
    agent,
    {
      events: calls(
        call("n1", "core__notify", { kind: "info", text: `Waiting on you: #${number}, and #${openNumber}; see PR #${number}` }),
        call("n3", "core__notify", { kind: "info", text: `Reopened: #${openNumber} (done)` }),
        call("n5", "core__notify", { kind: "info", text: `[#${number}](https://board.aidenhq.ai/#/tasks/${number}), \`[code](#/t/${number})\`, [open](#/t/${openNumber}), [PR #${number}](https://github.com/o/r/pull/${number}), [app](https://app.aidenhq.ai/tasks/${number}), [other](https://tracker.example/#/t/${number})` }),
        call("n4", "core__notify", { kind: "decision", text: "Pick", questions: [{ question: `Should #${number} stay open?`, options: ["Yes", "No"] }] }),
        call("n2", "core__task_create", { title: `Brief for #${number}`, body: `- #${number} still waiting on your decision, as T-${number}` }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "brief" });
  await w.settled(task);
  expect((await w.events("notice.owner")).map((e) => (e.body as { text: string }).text)).toEqual([`Waiting on you: #${number} (done), and #${openNumber}; see PR #${number}`, `Reopened: #${openNumber}`, `[#${number} (done)](#/t/T-${number}), \`[code](#/t/${number})\`, [open](#/t/T-${openNumber}), [PR #${number}](https://github.com/o/r/pull/${number}), [app](#/t/T-${number}), [other](https://tracker.example/#/t/${number})`, expect.stringContaining(`Should #${number} (done) stay open?`)]);
  const brief = await w.q("select title, body from core.tasks where title like 'Brief for%'");
  expect(brief).toEqual([{ title: `Brief for #${number} (done)`, body: `- #${number} (done) still waiting on your decision, as T-${number} (done)` }]);
});
