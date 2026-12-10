// The bridge to the new core (kernel/src/updates.ts cutoverPass): once a graduated core release names the product this host runs
// as the legacy product it imports, the check offers that release instead of any legacy one, writes root's cutover request at
// night or on Update now, and tells a stopped cutover once. Local repositories stand in for GitHub (updates-world.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check } from "../src/updates.ts";
import { testGit as git } from "./git.ts";
import { DAY, NIGHT, world } from "./updates-world.ts";

const CORE = "core-2026.12.10";

/** A world whose host runs K1 (data/applied-product) and whose distro's main lists core manifests; `rels` are the core
 * releases published on GitHub (true: a pre-release). */
function bridge({ legacy = "K1", rels = { [CORE]: false } as Record<string, boolean>, hook = true, channel = undefined as string | undefined } = {}) {
  const w = world();
  mkdirSync(join(w.root, "state"), { recursive: true });
  writeFileSync(join(w.root, "state", "applied-product"), `${w.K1}\n`);
  for (const name of Object.keys(rels)) {
    mkdirSync(join(w.distro.src, "core", "releases"), { recursive: true });
    writeFileSync(join(w.distro.src, "core", "releases", `${name}.json`), JSON.stringify({ release: name, kernel: "c".repeat(40), legacy: legacy === "K1" ? w.K1 : legacy, min_from: "core-2026.12.8.12", notes: ["The new core"] }));
  }
  // The core channel: what graduated (newest and the stops), never GitHub's pre-release flag.
  const graduated = Object.keys(rels).filter((n) => !rels[n]).sort();
  writeFileSync(join(w.distro.src, "core", "stable.json"), channel ?? JSON.stringify({ newest: graduated.at(-1) ?? null, stops: graduated.slice(0, -1) }));
  git(w.distro.src, "add", "-A");
  git(w.distro.src, "commit", "-qm", "core releases");
  w.distro.push();
  const legacyDownload = w.d.download;
  const request = join(w.root, "home", "aidenhq-cutover.request"), result = join(w.root, "cutover-result.json");
  const d = {
    ...w.d, cutoverRequest: request, cutoverResult: result, cutoverHook: () => hook,
    download: async (u: string) => {
      const tag = /\/releases\/tags\/(core-[\d.]+)$/.exec(u);
      if (!tag) return legacyDownload(u);
      if (!(tag[1]! in rels)) throw new Error(`${u} answered 404`);
      return { tag_name: tag[1], draft: false, prerelease: rels[tag[1]!] };
    },
  };
  const requested = () => (existsSync(request) ? readFileSync(request, "utf8").split(" ")[0] : null);
  const root = (phase: string, why: string, at: string) => writeFileSync(result, JSON.stringify({ release: CORE, phase, why, at }));
  return { w, d, requested, root };
}

test("a core release that imports this host's product is offered instead of any legacy release, and by day nothing moves", async () => {
  const { d, requested } = bridge();
  const s = await check({ ...d, now: () => DAY });
  assert.equal(s.available?.name, CORE, "the core release, not the newer legacy 2026.11.3");
  assert.equal(s.ready, undefined);
  assert.equal(requested(), null);
  assert.match(s.events!.find((e) => e.id === `available:${CORE}`)!.text, /moves this server onto the new core tonight between 2:00 AM and 5:00 AM/);
});

test("at night with auto-updates on, the cutover request is written once and no legacy release is prepared", async () => {
  const { d, requested } = bridge();
  const s = await check({ ...d, now: () => NIGHT });
  assert.equal(requested(), CORE);
  assert.ok(s.cutover?.requested);
  assert.equal(s.ready, undefined, "a legacy release would move the host off the product the importer reads");
  // Running: the next pass doesn't ask again.
  const before = readFileSync(d.cutoverRequest!, "utf8");
  await check({ ...d, now: () => new Date(NIGHT.getTime() + 60_000) });
  assert.equal(readFileSync(d.cutoverRequest!, "utf8"), before);
});

test("a cutover that stopped is told once; the night doesn't ask again, Update now does", async () => {
  const { d, requested, root } = bridge();
  await check({ ...d, now: () => NIGHT });
  root("rolled_back", "verify: counts failed", new Date(NIGHT.getTime() + 30 * 60_000).toISOString());
  const later = new Date(NIGHT.getTime() + 3_600_000);
  const s = await check({ ...d, now: () => later });
  const told = s.events!.filter((e) => e.id.startsWith("cutover-stopped:"));
  assert.equal(told.length, 1);
  assert.match(told[0]!.text, /stopped, and this server runs as before \(rolled_back: verify: counts failed\)\. The night won't try it again/);
  assert.ok(s.failed?.includes(CORE));
  assert.equal(s.cutover?.requested, undefined);
  const again = await check({ ...d, now: () => new Date(NIGHT.getTime() + 24 * 3_600_000) });
  assert.equal(again.events!.filter((e) => e.id.startsWith("cutover-stopped:")).length, 1, "told once");
  assert.equal(again.cutover?.requested, undefined, "the night leaves a stopped cutover alone");
  const asked = await check({ ...d, now: () => DAY }, { release: CORE, by: "owner" });
  assert.ok(asked.cutover?.requested);
  assert.equal(requested(), CORE);
});

test("without root's trigger the owner is told the one command, nothing is requested, and the instruction goes once it is done", async () => {
  const { d, requested } = bridge({ hook: false });
  const s = await check({ ...d, now: () => NIGHT });
  assert.equal(requested(), null);
  assert.match(s.events!.find((e) => e.id === `cutover-hook:${CORE}`)!.text, /Run once on the server: sudo AIDENHQ_USER=\S+ bash .+\/ops\/vm\/setup\.sh, then press Update now/);
  const ran = await check({ ...d, cutoverHook: () => true, now: () => DAY }, { release: CORE, by: "owner" });
  assert.equal(ran.events!.some((e) => e.id.startsWith("cutover-hook:")), false);
  assert.equal(requested(), CORE);
});

test("a core release that imports another product, or one not graduated, is not this host's: legacy updates go on", async () => {
  for (const b of [bridge({ legacy: "d".repeat(40) }), bridge({ rels: { [CORE]: true } })]) {
    const s = await check({ ...b.d, now: () => NIGHT });
    assert.equal(s.available?.name, "2026.11.3");
    assert.equal(s.ready?.release, "2026.11.3");
    assert.equal(b.requested(), null);
  }
});

test("the rehearsal: the host's own check names a pre-release, which goes now and stays marked for the kernel's later passes", async () => {
  const { d, requested, root } = bridge({ rels: { [CORE]: true } });
  process.env.AIDENHQ_CUTOVER_CANDIDATE = CORE;
  try {
    const s = await check({ ...d, now: () => DAY });
    assert.equal(requested(), CORE);
    assert.equal(s.cutover?.candidate, true);
  } finally { delete process.env.AIDENHQ_CUTOVER_CANDIDATE; }
  root("failed", "checked: legacy units this cutover does not know: x.service", new Date(DAY.getTime() + 60_000).toISOString());
  const s = await check({ ...d, now: () => new Date(DAY.getTime() + 3_600_000) });
  assert.equal(s.available?.name, CORE, "the mark keeps the pre-release in view without the environment");
  assert.equal(s.events!.filter((e) => e.id.startsWith("cutover-stopped:")).length, 1);
});

test("the rehearsal's named release comes before a newer graduated one that imports the same product", async () => {
  const { d, requested } = bridge({ rels: { [CORE]: true, "core-2026.12.11": false } });
  process.env.AIDENHQ_CUTOVER_CANDIDATE = CORE;
  try {
    const s = await check({ ...d, now: () => DAY });
    assert.equal(s.available?.name, CORE);
    assert.equal(requested(), CORE);
  } finally { delete process.env.AIDENHQ_CUTOVER_CANDIDATE; }
});

test("a legacy apply prepared or in flight lands before the cutover is asked for", async () => {
  const { d, requested } = bridge();
  const state = join(d.dir, "state.json");
  mkdirSync(d.dir, { recursive: true });
  writeFileSync(state, JSON.stringify({ ready: { release: "2026.11.3", kernel: "k", from: "2026.11.2", branch: "b", sha: "s", by: "auto-update", notes: [], compare: "" } }));
  const s = await check({ ...d, now: () => NIGHT });
  assert.equal(requested(), null);
  assert.equal(s.cutover?.requested, undefined);
});

test("a run refused before it began (GitHub's rate limit) is asked again, and told only once it keeps failing", async () => {
  const { d, requested, root } = bridge();
  let at = NIGHT.getTime();
  for (let i = 1; i <= 3; i++) {
    const s = await check({ ...d, now: () => new Date(at) });
    assert.ok(s.cutover?.requested, `try ${i} is asked for`);
    assert.equal(requested(), CORE);
    root("not_started", "GitHub's rate limit for this server is used up", new Date(at + 60_000).toISOString());
    at += 20 * 60_000;
  }
  const s = await check({ ...d, now: () => new Date(at) });
  assert.equal(s.events!.filter((e) => e.id.startsWith("cutover-stopped:")).length, 1, "told once, after the third");
  assert.ok(s.failed?.includes(CORE));
  assert.equal(s.cutover?.requested, undefined);
});

test("the owner's Update now that didn't start is told at once: nothing asks again by itself", async () => {
  const { d, root } = bridge();
  await check({ ...d, now: () => DAY }, { release: CORE, by: "owner" });
  root("not_started", "the updater binary of core-2026.12.10 could not be fetched", new Date(DAY.getTime() + 60_000).toISOString());
  const s = await check({ ...d, now: () => new Date(DAY.getTime() + 600_000) });
  const told = s.events!.filter((e) => e.id.startsWith("cutover-stopped:"));
  assert.equal(told.length, 1);
  assert.match(told[0]!.text, /didn't start \(the updater binary .* could not be fetched\)\. Nothing changed; press Update now/);
  assert.ok(!s.failed?.includes(CORE), "not held off: nothing changed");
});

test("graduated is the core channel's word, not GitHub's pre-release flag; a channel that doesn't read holds legacy updates", async () => {
  // Promotion never clears the pre-release flag: a release the channel names is offered though GitHub still marks it pre-release.
  const listed = bridge({ rels: { [CORE]: true }, channel: JSON.stringify({ newest: CORE, stops: [] }) });
  assert.equal((await check({ ...listed.d, now: () => DAY })).available?.name, CORE);
  const broken = bridge({ channel: "{ not json" });
  const s = await check({ ...broken.d, now: () => NIGHT });
  assert.equal(s.checkFailed, true);
  assert.equal(s.ready, undefined, "no legacy release is prepared while the channel can't be read");
});
