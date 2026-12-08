import { expect, test } from "bun:test";
import { plan } from "../src/tools.ts";

const FLEET = ["Aiden-HQ/*"];
const raw = {
  defaults: "cautious",
  repos: {
    "acme/web": { caps: { rounds: 5, ci_rounds: 2 }, by_tier: { trivial: { merge: "off" }, standard: { merge: "off" } }, stop_label: "halt", handoff: "none" },
    "Aiden-HQ/own": { handoff: "all" },
  },
};
const ship = (p: ReturnType<typeof plan>) => p.changes.ship as { repos: Record<string, unknown> };

test("reset drops fields and nested leaves back to the preset, and a map it empties goes with it", () => {
  const p = plan({ repo: "acme/web", change: { reset: ["caps.rounds", "by_tier.trivial.merge", "stop_label"] } }, raw, false, FLEET);
  expect(p.problems).toEqual([]);
  expect(ship(p).repos["acme/web"]).toEqual({ caps: { ci_rounds: 2 }, by_tier: { standard: { merge: "off" } }, handoff: "none" });
  const all = plan({ repo: "acme/web", change: { reset: ["caps.rounds", "caps.ci_rounds", "by_tier.trivial.merge", "by_tier.standard.merge"] } }, raw, false, FLEET);
  expect(ship(all).repos["acme/web"]).toEqual({ stop_label: "halt", handoff: "none" });
  // Resetting a limit back to the cautious preset is a tightening only when it lowers; raising it back is the owner's.
  expect(p.loosened).toContain("acme/web.by_tier.trivial.merge");
});

test("a tier's approval is reset to the preset like its merge, and skip has none to reset", () => {
  const own = { defaults: "cautious", repos: { "acme/web": { by_tier: { standard: { approve: "on", merge: "off" }, trivial: { approve: "off" } } } } };
  const p = plan({ repo: "acme/web", change: { reset: ["by_tier.standard.approve", "by_tier.trivial.approve"] } }, own, false, FLEET);
  expect(ship(p).repos["acme/web"]).toEqual({ by_tier: { standard: { merge: "off" } } });
  expect(() => plan({ repo: "acme/web", change: { reset: ["by_tier.skip.approve"] } }, own, false, FLEET)).toThrow("can't reset");
});

test("the unwatched merge and a tier's merge are set and reset through ship_configure, as the Ship page's merge controls do", () => {
  const own = { defaults: "cautious", repos: { "acme/web": { by_tier: { skip: { merge: "off" } }, unwatched: { merge: "off" } } } };
  const set = plan({ repo: "acme/web", change: { unwatched: { merge: "ready" }, by_tier: { sensitive: { merge: "off" } } } }, own, false, FLEET);
  expect(ship(set).repos["acme/web"]).toEqual({ by_tier: { skip: { merge: "off" }, sensitive: { merge: "off" } }, unwatched: { merge: "ready" } });
  const p = plan({ repo: "acme/web", change: { reset: ["unwatched.merge", "by_tier.skip.merge"] } }, own, false, FLEET);
  expect(ship(p).repos["acme/web"]).toEqual({});
});

test("reset takes only listed fields as a list", () => {
  expect(() => plan({ repo: "acme/web", change: { reset: ["preset"] } }, raw, false, FLEET)).toThrow("can't reset");
  expect(() => plan({ repo: "acme/web", change: { reset: "caps.rounds" } }, raw, false, FLEET)).toThrow("list of fields");
});

test("edits applies several repos and the kill switch together", () => {
  const p = plan({ edits: { repos: { "acme/web": { handoff: "none" }, defaults: "full" }, paused: true } }, raw, false, FLEET);
  expect(p.summary).toEqual(["acme/web changed", "defaults changed", "ship paused"]);
  expect(p.changes.ship_paused).toBe(true);
  expect((p.changes.ship as { defaults: unknown }).defaults).toBe("full");
  expect(p.loosened).toContain("defaults.caps.rounds");
  expect(() => plan({ repo: "acme/web", edits: { paused: true } }, raw, false, FLEET)).toThrow("not both");
});

test("add and remove are the owner's: an agent is refused, the owner's proposal changes one entry", () => {
  expect(() => plan({ repo: "acme/new", add: true }, raw, false, FLEET)).toThrow("owner's");
  expect(() => plan({ repo: "acme/web", remove: true }, raw, false, FLEET)).toThrow("owner's");
  const added = plan({ repo: "acme/new", add: true, change: "full" }, raw, false, FLEET, true);
  expect(ship(added).repos["acme/new"]).toBe("full");
  expect(added.summary).toEqual(["acme/new: added to Ship"]);
  expect(() => plan({ repo: "acme/web", add: true }, raw, false, FLEET, true)).toThrow("already on Ship");
  const removed = plan({ repo: "acme/web", remove: true }, raw, false, FLEET, true);
  expect(Object.keys(ship(removed).repos)).toEqual(["Aiden-HQ/own"]);
  // A fleet repo stays covered, so its entry can't be removed.
  expect(() => plan({ repo: "Aiden-HQ/own", remove: true }, raw, false, FLEET, true)).toThrow("fleet repo stays covered");
  expect(() => plan({ repo: "acme/new", add: true, paused: true }, raw, false, FLEET, true)).toThrow("separately");
});

test("an agent dropping an entry off Ship (change: null) is refused, a fleet repo's entry may go", () => {
  expect(() => plan({ repo: "acme/web", change: null }, raw, false, FLEET)).toThrow("removing a repo");
  expect(plan({ repo: "Aiden-HQ/own", change: null }, raw, false, FLEET).problems).toEqual([]);
  expect(() => plan({ edits: { repos: { "acme/web": null } } }, raw, false, FLEET)).toThrow("removing a repo");
});
