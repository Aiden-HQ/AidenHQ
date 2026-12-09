import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// The event path is database work only: a burst of change-feed events across many adopted PRs reads nothing from GitHub and puts
// each PR off once; the work pass (`ship.due`) then rounds each PR once.

const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
let h: ShipWorld;
const REPO = "acme/api";
const PRS = 10;
const EVENTS_PER_PR = 5;

test("a burst of feed events across many PRs costs milliseconds each, and the work pass rounds each PR once", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const numbers = Array.from({ length: PRS }, (_, k) => 400 + k);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by) select $1, n, 'active', 'label', 'h1', 'maya' from unnest($2::int[]) as n", [REPO, numbers]);
  let pos = 60_000;
  const kinds = ["check_run.completed", "pull_request_review.submitted", "status", "pull_request.synchronize", "pull_request_review.submitted"];
  const events = numbers.flatMap((n) => kinds.slice(0, EVENTS_PER_PR).map((kind) => ({
    position: String(pos++), source: "github", kind, actor: { kind: "connector", connection: "github" },
    body: { resource: REPO, data: kind === "check_run.completed" || kind === "status" ? { prs: [n], head: "h1" } : { number: n, head: "h1" } },
  })));
  const before = (await h.asked()).length;
  const started = performance.now();
  const r = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events }, 30_000, {});
  const ms = performance.now() - started;
  if (!("ok" in r)) throw new Error(r.why);
  console.log(`ship.on_github: ${events.length} events across ${PRS} PRs in ${Math.round(ms)} ms (${(ms / events.length).toFixed(2)} ms/event)`);
  expect((await h.asked()).length).toBe(before);
  const out = Array.isArray(r.value) ? r.value : [];
  expect(out.filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit")).toHaveLength(1);
  expect(ms / events.length).toBeLessThan(50);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where rounded_at = 'epoch'")).rows[0]?.n).toBe(PRS);
  // The pass reads each PR once and rounds it.
  const pass = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(pos++), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, 30_000, {});
  if (!("ok" in pass)) throw new Error(pass.why);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where rounded_at = 'epoch'")).rows[0]?.n).toBe(0);
  const read = (await h.asked()).slice(before).map((a) => Number(a.number));
  expect([...new Set(read)].sort()).toEqual(numbers);
});
