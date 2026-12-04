import { expect, it } from "bun:test";
import { scopeIssues, sourceHealth } from "../src/sources.js";
import { setup } from "./scope-issues-kit.js";

// /internal/sources' two scope lists (sources.ts scopeIssues) against real Postgres SQL (PGlite): a scope whose newest pass is
// `status = 'retired'` is in neither, and a re-added scope whose newest pass is a normal failure returns to both.

it("a retirement marker never counts as a source's or a scope's last good pass, and a fully retired source drops out", async () => {
  const { run, deps } = await setup();
  await run("org:acme", 40, { error: "boom" });
  await run("org:acme", 1, { status: "retired" });
  // This scope's only non-error row is a marker: it is not a good pass. With nothing else synced, the source drops out.
  expect(await sourceHealth(deps)).toEqual([]);

  // A still-synced scope keeps the source reported, and the retirement marker is not its last good pass.
  await run("org:live", 3, { total: 5, fetched: 5 });
  await run("org:live", 0.1, { error: "boom" });
  expect(await sourceHealth(deps)).toEqual([{ source: "github", last_ok: expect.any(Date), failing: true }]);

  // Every scope retired: the source is not reported at all (its sync is off).
  await run("org:live", 0.05, { status: "retired" });
  expect(await sourceHealth(deps)).toEqual([]);

  // Re-added and already failing: the success from before its retirement is not its last good pass, so the alert is not held.
  await run("org:live", 0.01, { error: "boom" });
  expect(await sourceHealth(deps)).toEqual([{ source: "github", last_ok: null, failing: true }]);
});

it("a retired row is only the newest one that counts: an older retirement does not hide a later failure", async () => {
  const { run, deps } = await setup();
  await run("org:acme", 40, { status: "retired" });
  await run("org:acme", 30, { error: "boom" });
  await run("org:acme", 1, { error: "boom" });
  const out = await scopeIssues(deps);
  expect(out.failing.map((r) => r.scope)).toEqual(["org:acme"]);
});

it("a scope with one failure and no pass after it is not 'every pass has failed' (a rename leaves exactly that behind)", async () => {
  const { run, deps } = await setup();
  // The old scope of a renamed repo: one failed pass, then nothing syncs it, and no retired marker was written.
  await run("repo:local/old-instance", 30, { error: "outbox stalled: kernel not accepting" });
  // A live scope that has failed every pass for over a day: still reported.
  await run("repo:acme/live", 30, { error: "boom" });
  await run("repo:acme/live", 2, { error: "boom" });

  const out = await scopeIssues(deps);
  expect(out.failing.map((r) => r.scope)).toEqual(["repo:acme/live"]);
  // Once a second pass fails on the old scope it is a real run of failures: it comes back by itself.
  await run("repo:local/old-instance", 1, { error: "outbox stalled: kernel not accepting" });
  expect((await scopeIssues(deps)).failing.map((r) => r.scope).sort()).toEqual(["repo:acme/live", "repo:local/old-instance"]);
});
