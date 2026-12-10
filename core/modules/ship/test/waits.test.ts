import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WAITS, type WaitCode } from "../src/round.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { handled, resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// Every wait Ship makes has an owner and an exit (round.ts `WAITS`): a person's wait is said on the PR and lifted by that person
// (a new commit, a review, a hand-off); a machine's has a bound, past which the PR and `ship_status` say it is late while Ship keeps
// retrying. No wait is a stored hold: each round derives it again from GitHub's facts and Ship's rows.

const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
const REPO = "acme/api";
const codes = Object.keys(WAITS) as WaitCode[];
const src = ["round.ts", "subscriber.ts", "repair.ts"].map((f) => readFileSync(join(import.meta.dir, "../src", f), "utf8")).join("\n");

test("every wait has an owner, and a machine's wait has a bound while a person's has none", () => {
  for (const code of codes) {
    const w = WAITS[code];
    expect({ code, owner: typeof w.owner }).toEqual({ code, owner: "string" });
    expect({ code, bounded: w.bound !== null }).toEqual({ code, bounded: w.owner !== "person" });
    // A hold is only ever a person's: a machine's wait is retried, never parked.
    if ("hold" in w) expect({ code, owner: w.owner }).toEqual({ code, owner: "person" });
  }
});

test("every wait in the table is one a round can make (no dead codes), and the rounds make no code outside it", () => {
  const table = src.slice(src.indexOf("export const WAITS"), src.indexOf("export type WaitCode"));
  const rest = src.replace(table, "");
  for (const code of codes) expect({ code, made: new RegExp(`["']${code}["']`).test(rest) }).toEqual({ code, made: true });
  const made = [...rest.matchAll(/\bwait\(\s*"([a-z_]+)"|code: "([a-z_]+)"/g)].map((m) => m[1] ?? m[2]);
  for (const code of made) expect({ code, known: codes.includes(code as WaitCode) }).toEqual({ code, known: true });
});

test("a machine's wait past its bound is said on the PR and in ship_status, owner and all; a person's wait never is", async () => {
  const h: ShipWorld = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  // A member's PR whose checks have run for three hours (checks_running is GitHub's, bounded at two).
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await handled(h, "subscriber:ship.on_github", { events: [{ position: "9099", source: "github", kind: "pull_request.labeled", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 600, label: "ship", actor: "maya" } } }] });
  await h.db.owner.pool.query("update mod_ship.adoptions set wait_since = now() - interval '3 hours', next_at = now() where number = 600");
  const out = (await handled(h, "subscriber:ship.on_ship", { events: [{ position: "9100", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] })) as { tool?: string; args?: { body?: string } }[];
  expect(out.filter((e) => e.tool === "pr_note").map((e) => e.args?.body)).toEqual([expect.stringContaining("waited on GitHub longer than expected at h1")]);
  const status = await h.host.workers.invoke("ship", "tool:ship.ship_status", { repo: REPO }, 20_000, { bound: { connection: "ship", account: "default" } });
  expect("ok" in status ? (status.value as { holds: unknown[] }).holds : status).toContainEqual(expect.objectContaining({ number: 600, owner: "github", state: "late" }));
  // A fleet PR, which hears no routine status, hears this too.
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  await handled(h, "subscriber:ship.on_github", { events: [{ position: "9101", source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: 601, head: "h1" } } }] });
  await h.db.owner.pool.query("update mod_ship.adoptions set wait_since = now() - interval '3 hours', next_at = now() where number = 601");
  const fleet = (await handled(h, "subscriber:ship.on_ship", { events: [{ position: "9102", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] })) as { tool?: string; args?: { number?: number; body?: string } }[];
  expect(fleet.filter((e) => e.tool === "pr_note" && e.args?.number === 601).map((e) => e.args?.body)).toEqual([expect.stringContaining("waited on GitHub longer than expected at h1")]);
  // Paused, Ship reads nothing again, so no wait is called late.
  await h.setting("ship_paused", true);
  const paused = await h.host.workers.invoke("ship", "tool:ship.ship_status", { repo: REPO }, 20_000, { bound: { connection: "ship", account: "default" } });
  expect("ok" in paused ? (paused.value as { holds: { state: string }[] }).holds.filter((x) => x.state === "late") : paused).toEqual([]);
  await h.setting("ship_paused", false);
});
