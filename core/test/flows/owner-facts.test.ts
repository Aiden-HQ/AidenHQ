import { afterEach, expect, test } from "bun:test";
import { kernelFacts } from "../../src/lifecycle/index.ts";
import { fitResult, fitText, resultText } from "../../src/loop/index.ts";
import { close, namedOpen } from "../../src/work/index.ts";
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
  const events = Array.from({ length: 40 }, (_, i) => ({ id: `e${i}`, title: `Meeting number ${i}`, start: "2026-12-09T08:30:00Z" }));
  const text = fitResult(events, 1_000);
  expect(text.length).toBeLessThanOrEqual(1_000);
  const out = JSON.parse(text) as { items: { id: string }[]; output_truncated: { shown: number; omitted: number; total: number; how: string } };
  expect(out.items.length).toBe(out.output_truncated.shown);
  expect(out.output_truncated).toMatchObject({ total: 40, omitted: 40 - out.items.length });
  expect(out.items.at(-1)?.id).toBe(`e${out.items.length - 1}`);
  expect(out.output_truncated.how).toContain("narrower range");

  // An object with one big list keeps its other fields and the list's whole leading rows.
  const wrapped = JSON.parse(fitResult({ account: "work", events }, 1_000)) as { account: string; events: unknown[]; output_truncated: { shown: number } };
  expect(wrapped.account).toBe("work");
  expect(wrapped.events.length).toBe(wrapped.output_truncated.shown);

  // Within the cap nothing changes.
  expect(fitResult(events.slice(0, 2), 1_000)).toBe(JSON.stringify(events.slice(0, 2)));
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

test("only a task named as open is read as a claim: not a neutral mention, another system's number, or a closed one beside it", () => {
  expect(namedOpen("- #22970: both stay paused until you decide\n- PR #3656 is still waiting\n- Closed #22490 with the link\n- details in T-7 and #8.")).toEqual([22970]);
  expect(namedOpen("#42 is still waiting; #43 is done, #44 stays open")).toEqual([42, 44]);
  expect(namedOpen("#42 is still waiting, #43 is done")).toEqual([42]);
});

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});
const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));

test("a notice or an owner task that lists a closed task as open is refused with its state; saying it is closed goes out", async () => {
  w = await loopWorld();
  const agent = await w.agent("briefer");
  const old = await w.task(agent, { title: "Old decision" });
  await w.settled(old);
  await w.tx((x) => close(x, old, "done", w!.owner));
  const number = Number((await w.q("select number from core.tasks where id = $1", [old]))[0]?.number);
  w.replyAs(
    agent,
    {
      events: calls(
        call("n1", "core__notify", { kind: "info", text: `Waiting on you: #${number} (both stay paused until you decide)` }),
        call("n2", "core__task_create", { title: "Daily brief", body: `Needs you:\n- #${number} still waiting on your decision` }),
        call("n3", "core__notify", { kind: "info", text: `Settled: #${number} was decided and closed` }),
      ),
    },
    { events: answer("NO_REPLY") },
  );
  const task = await w.task(agent, { title: "brief" });
  await w.settled(task);
  const sent = w.calls(agent).map((c) => c.text);
  expect(sent[0]).toStartWith("error: stale_task: Nothing was sent");
  expect(sent[0]).toContain(`#${number} is done`);
  expect(sent[1]).toStartWith("error: stale_task:");
  expect(sent[2]).toContain("queued");
  expect((await w.events("notice.owner")).map((e) => (e.body as { text: string }).text)).toEqual([`Settled: #${number} was decided and closed`]);
});
