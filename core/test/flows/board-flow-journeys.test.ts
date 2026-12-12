import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Journeys } from "@aidenhq/core-sdk";
import { z } from "zod";
import { append } from "../../src/events/index.ts";
import type { Registry } from "../../src/modhost/index.ts";
import { boardWorld, type BoardWorld } from "../board-world.ts";

let w: BoardWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

// The journeys the shipped GitHub and code review manifests declare, read from the files: the test fails when a declaration stops reading.
const declared = (module: string) => z.object({ journeys: Journeys, connections: z.record(z.string(), z.unknown()).optional() }).parse(Bun.YAML.parse(readFileSync(new URL(`../../modules/${module}/manifest.yaml`, import.meta.url), "utf8")));
const Flow = z.object({
  lifecycles: z.array(
    z.object({
      module: z.string(),
      name: z.string(),
      open: z.number(),
      waiting: z.number(),
      finished: z.number(),
      steps: z.array(z.object({ name: z.string(), n: z.number(), medianMs: z.number().nullable() })),
      idle: z.array(z.object({ reason: z.string(), n: z.number(), medianMs: z.number().nullable() })),
      rows: z.array(
        z.object({
          subject: z.string(),
          endedAt: z.string().nullable(),
          author: z.object({ name: z.string(), kind: z.string() }).nullable(),
          steps: z.array(z.object({ name: z.string(), startedAt: z.string(), endedAt: z.string().nullable(), rounds: z.number() })),
          waits: z.array(z.object({ reason: z.string(), startedAt: z.string(), endedAt: z.string().nullable() })),
        }),
      ),
    }),
  ),
});

test("a pull request's journey shows its steps, rounds, waits and author; checks and queue groups pair by id, from the feed's events and the kernel's check events", async () => {
  const mods = new Map(["github"].map((name) => [name, { name, tier: "official", dir: "/nonexistent", digest: "d", manifest: declared(name), graphql: new Map() }]));
  let reg: Registry | undefined;
  w = await boardWorld({ ports: { modules: { registry: () => reg, catalogue: () => [] } } });
  const x = w;
  reg = { ws: x.ws, modules: mods as unknown as Registry["modules"], refused: new Map(), attests: () => false, connection: () => undefined, resolve: () => undefined, channels: () => [], holder: () => undefined };
  const now = Date.now();
  const ev = (source: string, sourceId: string, kind: string, minutesAgo: number, body: object) => x.tx((t) => append(t.tx, x.ws, { source, sourceId, kind, actor: { kind: "system" }, body: { account: "", resource: "acme/api", ...body }, at: new Date(now - minutesAgo * 60_000) }));
  // PR 8 (a bot's) opens first, so the merge group below names it (the log is read in the order it was written).
  await ev("github", "acme/api#8:opened", "pull_request.opened", 120, { author: "dependabot[bot]", bot: true, data: { number: 8, draft: false, author_kind: "outside" } });
  // PR 8's two reviews overlap: each step ends at its own finish.
  await ev("core", "check.started:chk_p", "check.started", 118, { sandbox: "chk_p", run: "code-review", repo: "acme/api", spec: { pr: "8" } });
  await ev("core", "check.started:chk_q", "check.started", 117, { sandbox: "chk_q", run: "code-review", repo: "acme/api", spec: { pr: "8" } });
  await ev("core", "check.finished:chk_p:1", "check.finished", 110, { sandbox: "chk_p", verdict: "pass" });
  // PR 7 (an agent's): opened, checked, pushed again, pushed twice (one step, two rounds), AI-reviewed, reviewed by a person, queued, merged.
  await ev("github", "acme/api#7:opened", "pull_request.opened", 300, { author: "aiden-bot", text: "Fix the export", data: { number: 7, draft: false, author_kind: "agent" } });
  await ev("github", "check:1", "check_run.completed", 280, { data: { head: "h1", prs: [7] } });
  await ev("github", "acme/api#7:head:g.1", "pull_request.synchronize", 240, { data: { number: 7 } });
  await ev("github", "acme/api#7:head:g.2", "pull_request.synchronize", 235, { data: { number: 7 } });
  await ev("core", "check.started:chk_1", "check.started", 230, { sandbox: "chk_1", run: "code-review", repo: "acme/api", spec: { pr: "7" } });
  await ev("core", "check.started:chk_x", "check.started", 229, { sandbox: "chk_x", run: "ci", repo: "acme/api", spec: { pr: "7" } });
  await ev("core", "check.finished:chk_x:1", "check.finished", 215, { sandbox: "chk_x", verdict: "pass" });
  await ev("core", "check.finished:chk_1:1", "check.finished", 200, { sandbox: "chk_1", verdict: "pass" });
  await ev("github", "review:5", "pull_request_review.submitted", 150, { author: "dana", data: { number: 7, state: "APPROVED" } });
  await ev("github", "merge_group:abc", "merge_group.checks_requested", 100, { data: { head: "m1", prs: [{ number: 7, head: "h2" }, { number: 8, head: "h9" }] } });
  // PR 8 is dequeued without merging: the group closes and its wait ends there.
  await ev("github", "merge_group_closed:abc", "merge_group.closed", 95, { data: { head: "m1" } });
  await ev("github", "acme/api#7:merged:abc", "pull_request.closed", 60, { data: { number: 7, merged: true } });
  // PR 8 (a bot's) is still waiting on its checks; a check on another head names neither.
  // A pending commit status is no result; a terminal one is.
  await ev("github", "status:1", "status", 119, { data: { head: "h8", state: "pending", prs: [8] } });
  await ev("github", "check:2", "check_run.completed", 80, { data: { head: "zz", prs: [99] } });
  // PR 9 (a person's) has an open review wait only.
  await ev("github", "acme/api#9:opened", "pull_request.opened", 30, { author: "dana", data: { number: 9, draft: false, author_kind: "owner" } });
  await ev("github", "status:2", "status", 25, { data: { head: "h9", state: "success", prs: [9] } });

  // Two accounts recording one pull request are two items; one account's close finishes only its own.
  const acct = (account: string, id: string, kind: string, minutesAgo: number) => ev("github", `${encodeURIComponent(account)}/${id}`, kind, minutesAgo, { account });
  await acct("a@x.test", "acme/api#11:opened", "pull_request.opened", 20);
  await acct("b@y.test", "acme/api#11:opened", "pull_request.opened", 19);
  await acct("b@y.test", "acme/api#11:closed:t", "pull_request.closed", 10);

  // A draft waits on no review until it is ready; a close and a reopen put the pull request back in progress, the closed time in no step.
  await ev("github", "acme/api#12:opened", "pull_request.opened", 60, { data: { number: 12, draft: true } });
  await ev("github", "acme/api#12:draft", "pull_request.ready_for_review", 40, { data: { number: 12, draft: false } });
  await ev("github", "acme/api#12:closed:a", "pull_request.closed", 30, { data: { number: 12 } });
  await ev("github", "acme/api#12:reopened:1", "pull_request.reopened", 10, { data: { number: 12, draft: false } });

  const { lifecycles } = Flow.parse((await x.call("GET", "/api/flow", { input: { days: 1 } })).body);
  const pr = lifecycles.find((l) => l.module === "github");
  expect(pr).toMatchObject({ open: 4, finished: 2, waiting: 4 });
  const row = (s: string) => pr?.rows.find((r) => r.subject === s);
  const min = (t: string | null, u: string | null) => Math.round((Date.parse(u ?? "") - Date.parse(t ?? "")) / 60_000);
  // The steps run to the next step's first event, the last to the end; a wait ends at its closing event, or at the end.
  expect(row("acme/api#7")?.steps.map((s) => [s.name, min(s.startedAt, s.endedAt), s.rounds])).toEqual([["open", 60, 1], ["pushed", 10, 2], ["ai_review", 30, 1], ["reviewed", 50, 1], ["merge_queue", 5, 1]]);
  expect(row("acme/api#7")?.waits.map((s) => [s.reason, min(s.startedAt, s.endedAt)]).sort()).toEqual([["ai_review", 30], ["checks", 20], ["checks", 180], ["merge_queue", 5], ["review", 150]].sort());
  // In progress: the checks wait is still open on PR 8 (the other head's check named PR 99).
  expect(row("acme/api#8")?.waits.map((w) => [w.reason, w.endedAt !== null])).toEqual([["checks", false], ["review", false], ["ai_review", true], ["ai_review", false], ["merge_queue", true]]);
  // Its two overlapping reviews are two steps, each ending at its own finish (the second is cut off by the queue).
  expect(row("acme/api#8")?.steps.map((s) => [s.name, min(s.startedAt, s.endedAt)])).toEqual([["open", 2], ["ai_review", 8], ["ai_review", 17], ["merge_queue", 5]]);
  expect(row("acme/api#9")?.waits).toMatchObject([{ reason: "checks", endedAt: expect.any(String) }, { reason: "review", endedAt: null }]);
  expect(row("acme/api#12")).toMatchObject({ endedAt: null });
  const upto = (t: string, u: string | null) => min(t, u ?? new Date(now).toISOString());
  expect(row("acme/api#12")?.waits.map((w) => [w.reason, upto(w.startedAt, w.endedAt)])).toEqual([["checks", 30], ["review", 10], ["review", 10]]);
  expect(row("acme/api#12")?.steps.map((x) => [x.name, upto(x.startedAt, x.endedAt), x.rounds])).toEqual([["open", 30, 2], ["open", 10, 1]]);
  // Authors: our agent, a bot account, a person.
  expect([7, 8, 9].map((n) => row(`acme/api#${n}`)?.author)).toEqual([{ name: "aiden-bot", kind: "agent" }, { name: "dependabot[bot]", kind: "bot" }, { name: "dana", kind: "human" }]);
  // Where the time went: every step that took place and what items waited on.
  expect(pr?.steps.map((s) => s.name)).toEqual(["open", "pushed", "ai_review", "reviewed", "merge_queue"]);
  expect(pr?.idle.find((i) => i.reason === "checks")).toMatchObject({ n: 5 });
  expect(pr?.idle.find((i) => i.reason === "ai_review")).toMatchObject({ n: 2, medianMs: 19 * 60_000 });
});
