import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspected, reclaim, stoppedFor, type Level, type ReclaimDeps } from "../../src/updater/index.ts";
import type { Result } from "../../src/updater/index.ts";

type Box = { id: string; running?: boolean; finishedAt?: string; labels?: Record<string, string>; goneAfterFirstRead?: boolean };
type Image = { id: string; digest: string; labels?: Record<string, string>; created?: string; tagged?: string; tags?: string[]; rmErr?: string };
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-09T08:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 60 * 60_000).toISOString();

function world(boxes: Box[], o: { fail?: string[]; restarted?: string[]; deleted?: string[]; level?: Level; keep?: string[] | null; images?: Image[]; preparing?: { dir: string; lock: string } } = {}) {
  const calls: string[][] = [];
  const seen = new Set<string>();
  const fail = (what: string) => (o.fail ?? []).includes(what);
  const run = async (argv: string[]): Promise<Result> => {
    calls.push(argv);
    const k = argv.slice(0, 2).join(" ");
    if (argv[0] === "timeout") return fail("cache") ? { code: 1, out: "", err: "daemon busy" } : { code: 0, out: (o.deleted ?? []).map((d) => `deleted: ${d}`).join("\n"), err: "" };
    if (k === "docker ps") {
      if (fail("ps")) return { code: 1, out: "", err: "daemon down" };
      // `-aq` without the label filter re-lists every container: a vanished one is no longer there.
      if (!argv.includes("--filter")) return { code: 0, out: boxes.filter((b) => !(b.goneAfterFirstRead && seen.has(b.id))).map((b) => b.id).join("\n"), err: "" };
      return { code: 0, out: boxes.filter((b) => b.labels?.["aidenhq.oneoff"] === "1").map((b) => b.id).join("\n"), err: "" };
    }
    if (k === "docker inspect") {
      const id = argv.at(-1) ?? "";
      const b = boxes.find((x) => x.id === id);
      // A container that vanished since the listing: inspect fails and `ps` no longer names it.
      if (b?.goneAfterFirstRead && seen.has(id)) return { code: 1, out: "", err: `Error: No such object: ${id}` };
      if (!b || fail(`inspect-${id}`)) return { code: 1, out: "", err: `Error: No such object: ${id}` };
      // A one-off restarted between the two reads: the second reads it running.
      if ((o.restarted ?? []).includes(id) && seen.has(id)) return { code: 0, out: `true|0001-01-01T00:00:00Z|||`, err: "" };
      seen.add(id);
      const l = b.labels ?? {};
      return { code: 0, out: `${b.running ?? false}|${b.finishedAt ?? "0001-01-01T00:00:00Z"}|${l["com.docker.compose.service"] ?? ""}|${l["aidenhq.computer"] ?? ""}|${l["aidenhq.sandbox"] ?? ""}`, err: "" };
    }
    if (k === "docker rm") return fail("rm") ? { code: 1, out: "", err: "in use" } : { code: 0, out: "", err: "" };
    if (k === "docker image") {
      if (fail("image")) return { code: 1, out: "", err: "image step failed" };
      if (argv.includes("ls")) return { code: 0, out: (o.images ?? []).flatMap((i) => (i.tags ?? ["<none>:<none>"]).map((t) => JSON.stringify({ ID: i.id, Digest: i.digest, Repository: t.split(":")[0], Tag: t.split(":")[1] }))).join("\n"), err: "" };
      if (argv.includes("inspect")) {
        const img = o.images?.find((x) => x.id === argv.at(-1));
        return img ? { code: 0, out: JSON.stringify({ labels: img.labels ?? null, created: img.created ?? ago(100), tagged: img.tagged ?? "0001-01-01T00:00:00Z" }), err: "" } : { code: 1, out: "", err: `Error: No such image: ${argv.at(-1)}` };
      }
      if (argv.includes("rm")) {
        const bad = o.images?.find((x) => x.rmErr && (argv.includes(x.id) || (x.tags ?? []).some((t) => argv.includes(t))));
        return bad ? { code: 1, out: "", err: bad.rmErr ?? "" } : { code: 0, out: "", err: "" };
      }
    }
    return { code: 0, out: "", err: "" };
  };
  // The release manifests' digests, as wire.ts reads them; `null` is a manifest that could not be read.
  const keep = o.keep === null ? undefined : (o.keep ?? ["sha256:current"]);
  const deps: ReclaimDeps = { run, now: () => NOW, ...(keep ? { keep } : {}), ...(o.preparing ? { preparing: o.preparing } : {}) };
  return { calls, run: () => reclaim(o.level ?? "routine", deps), order: () => calls.map((c) => c.join(" ")) };
}

// The ladder, row by row: what each level removes and what it asks of the build cache. The rows match the four paths it
// replaced (an update's settle, the reserve prune, the 4-hourly reclaim with its cache cap, the disk alert's tight sweep).
test("each level of the ladder removes what its row says, and keeps the release images at every level", async () => {
  const boxes: Box[] = [{ id: "day-old", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } }, { id: "hour-old", finishedAt: ago(2), labels: { "aidenhq.oneoff": "1" } }];
  const images: Image[] = [{ id: "img-100h", digest: "sha256:old", created: ago(100) }, { id: "img-10h", digest: "sha256:recent", created: ago(10) }, { id: "img-release", digest: "sha256:current", created: ago(500) }];
  const ran = async (level: Level) => {
    const w = world(boxes, { level, images });
    const out = await w.run();
    const cmds = w.order();
    return {
      containers: cmds.filter((c) => c.startsWith("docker rm ")).map((c) => c.slice(10)),
      images: cmds.filter((c) => c.startsWith("docker image rm ")).map((c) => c.slice(16)),
      cache: cmds.filter((c) => c.startsWith("timeout ")).map((c) => c.split(" -af")[1]?.trim() ?? ""),
      problems: out.problems,
    };
  };
  expect(await ran("settle")).toEqual({ containers: [], images: ["img-100h", "img-10h"], cache: [], problems: [] });
  expect(await ran("reserve")).toEqual({ containers: [], images: ["img-100h", "img-10h"], cache: ["--filter until=168h", "--max-used-space 20GB"], problems: [] });
  expect(await ran("routine")).toEqual({ containers: ["day-old"], images: ["img-100h"], cache: ["--filter until=168h", "--max-used-space 20GB"], problems: [] });
  expect(await ran("tight")).toEqual({ containers: ["day-old", "hour-old"], images: ["img-100h", "img-10h"], cache: [""], problems: [] });
});

test("the filter: only a one-off stopped over a day and owned by nobody goes", async () => {
  const w = world([
    { id: "running", running: true, finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } },
    { id: "young", finishedAt: ago(2), labels: { "aidenhq.oneoff": "1" } },
    { id: "old", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } },
    { id: "service", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1", "com.docker.compose.service": "warehouse" } },
    { id: "computer", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1", "aidenhq.computer": "1" } },
    { id: "sandbox", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1", "aidenhq.sandbox": "job-9" } },
    { id: "never", labels: { "aidenhq.oneoff": "1" } },
    // Not labelled aidenhq.oneoff: a container someone started by hand. The sweep never reaches it.
    { id: "handmade", finishedAt: ago(30) },
  ]);
  const out = await w.run();
  expect(w.order().filter((c) => c.startsWith("docker rm"))).toEqual(["docker rm old"]);
  expect(out.removedContainers).toBe(1);
  expect(out.problems).toEqual([]);
});

test("a one-off restarted between the reads is kept; one whose state cannot be read is kept and told", async () => {
  const racy = world(
    [
      { id: "racy", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } },
      { id: "old", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } },
    ],
    { restarted: ["racy"] },
  );
  const out = await racy.run();
  expect(racy.order().filter((c) => c.startsWith("docker rm"))).toEqual(["docker rm old"]);
  expect(out.removedContainers).toBe(1);
  // The second inspect of "old" is the re-check, so a restarted one costs its own two reads.
  expect(racy.order().filter((c) => c.includes("racy")).length).toBe(2);

  // One that vanished between the listing and the read is nobody's problem: not removed, not a failure.
  const vanished = world([{ id: "gone", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" }, goneAfterFirstRead: true }]);
  const away = await vanished.run();
  expect(vanished.order().some((c) => c.startsWith("docker rm"))).toBe(false);
  expect(away.problems).toEqual([]);
  expect(away.removedContainers).toBe(0);

  const unreadable = world([{ id: "bad", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } }], { fail: ["inspect-bad"] });
  const bad = await unreadable.run();
  expect(unreadable.order().some((c) => c.startsWith("docker rm"))).toBe(false);
  expect(bad.problems.join(" ")).toContain("bad");
  expect(bad.problems).not.toEqual([]);
});

test("unused images over 48 h old go, keeping the current and previous releases' and aidenhq.keep ones, and no volume is ever pruned", async () => {
  const w = world([], {
    keep: ["sha256:current", "sha256:previous"],
    images: [
      { id: "img-current", digest: "sha256:current" },
      // The previous release's images were built long before the upgrade: a rollback still needs them.
      { id: "img-previous", digest: "sha256:previous", created: ago(24 * 30) },
      { id: "img-keep", digest: "sha256:app", labels: { "aidenhq.keep": "1" } },
      { id: "img-young", digest: "sha256:young", created: ago(2) },
      { id: "img-old", digest: "sha256:old", created: ago(49) },
      { id: "img-old2", digest: "sha256:old2", created: ago(24 * 9) },
    ],
  });
  const out = await w.run();
  expect(w.order().filter((c) => c.startsWith("docker image rm"))).toEqual(["docker image rm img-old", "docker image rm img-old2"]);
  expect(out.removedImages).toBe(2);
  expect(w.order().some((c) => c.includes("image prune"))).toBe(false);
  expect(w.order().some((c) => /volume\s+prune|system\s+prune|container\s+prune/.test(c))).toBe(false);
  expect(w.order().some((c) => c.startsWith("docker rm") && / -[a-z]*[fv]/.test(c))).toBe(false);
});

test("the no-age sweep removes a one-off stopped a minute ago, keeps owned and running ones, and keeps release and aidenhq.keep images", async () => {
  const w = world([
    { id: "young", finishedAt: new Date(NOW - 60_000).toISOString(), labels: { "aidenhq.oneoff": "1" } },
    { id: "running", running: true, finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } },
    { id: "service", finishedAt: ago(0.02), labels: { "aidenhq.oneoff": "1", "com.docker.compose.service": "warehouse" } },
    { id: "sandbox", finishedAt: ago(0.02), labels: { "aidenhq.oneoff": "1", "aidenhq.sandbox": "job-9" } },
    { id: "never", labels: { "aidenhq.oneoff": "1" } },
  ], {
    level: "tight",
    keep: ["sha256:current", "sha256:previous"],
    images: [
      { id: "img-current", digest: "sha256:current" },
      { id: "img-previous", digest: "sha256:previous" },
      { id: "img-keep", digest: "sha256:app", labels: { "aidenhq.keep": "1" } },
      { id: "img-unused", digest: "sha256:unused" },
      // Built months ago, pulled by the launcher a minute ago for an app it is about to start: in use by nothing yet, and kept.
      { id: "img-pulled", digest: "sha256:pulled", created: ago(24 * 90), tagged: ago(0.02) },
    ],
  });
  const out = await w.run();
  expect(w.order().filter((c) => c.startsWith("docker rm"))).toEqual(["docker rm young"]);
  expect(out.removedContainers).toBe(1);
  // Current and previous release images, and anything labelled aidenhq.keep, stay; the unused one goes with no age filter.
  expect(w.order().filter((c) => c.startsWith("docker image rm"))).toEqual(["docker image rm img-unused"]);
  expect(out.removedImages).toBe(1);
  expect(w.order().some((c) => c.includes("image prune"))).toBe(false);
  expect(out.problems).toEqual([]);
  expect(w.order().some((c) => /volume\s+prune|system\s+prune|container\s+prune/.test(c))).toBe(false);
  expect(w.order().some((c) => c.startsWith("docker rm") && / -[a-z]*[fv]/.test(c))).toBe(false);
});

test("a sweep with no manifest keep set keeps every image and tells it", async () => {
  const w = world([], { level: "tight", keep: null, images: [{ id: "img-unused", digest: "sha256:unused" }] });
  const out = await w.run();
  expect(w.order().some((c) => c.startsWith("docker image rm"))).toBe(false);
  expect(out.removedImages).toBe(0);
  expect(out.problems.join(" ")).toContain("every image was kept");
});

test("a failed step is told with its cause and the others still run", async () => {
  const w = world([{ id: "old", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } }], { fail: ["image", "cache"] });
  const out = await w.run();
  expect(w.order().some((c) => c === "docker rm old")).toBe(true);
  expect(out.problems.join(" ")).toContain("listing images: image step failed");
  expect(out.problems.join(" ")).toContain("pruning the week's unused build cache failed (1): daemon busy");
  expect(out.removedContainers).toBe(1);

  const noPs = world([], { fail: ["ps"] });
  expect((await noPs.run()).problems.join(" ")).toContain("one-off");

  // A step that throws (an image row Docker writes in a shape it never did) still leaves the build cache to its own step.
  const odd = world([], { images: [{ id: "img-old", digest: "sha256:old" }] });
  const run = odd.calls;
  const broken = await reclaim("routine", { run: async (argv) => {
    run.push(argv);
    if (argv.join(" ").startsWith("docker image ls")) return { code: 0, out: "not json", err: "" };
    return { code: 0, out: "", err: "" };
  }, now: () => NOW, keep: ["sha256:current"] });
  expect(broken.problems.join(" ")).toContain("pruning the images:");
  expect(odd.order().filter((c) => c.startsWith("timeout "))).toHaveLength(2);
});

test("an inspect line and a stop time read as Docker writes them", () => {
  expect(inspected("false|2026-12-08T00:00:00Z|||")).toEqual({ running: false, finishedAt: "2026-12-08T00:00:00Z", compose: "", computer: "", sandbox: "" });
  expect(inspected("nonsense")).toBeNull();
  const c = { running: false, finishedAt: "2026-12-08T00:00:00Z", compose: "", computer: "", sandbox: "" };
  expect(stoppedFor(c, NOW)).toBe(32 * 60 * 60_000);
  expect(stoppedFor({ ...c, running: true }, NOW)).toBeNull();
  expect(stoppedFor({ ...c, compose: "x" }, NOW)).toBeNull();
  // Docker's zero time: never started.
  expect(stoppedFor({ ...c, finishedAt: "0001-01-01T00:00:00Z" }, NOW)).toBeNull();
});

test("images go by id; one a container uses or one tagged twice stays quietly, and any other removal failure is told", async () => {
  const w = world([], {
    images: [
      { id: "img-tags", digest: "sha256:t", tags: ["app:a", "app:b"], rmErr: "Error: conflict: unable to delete img-tags (must be forced) - image is referenced in multiple repositories" },
      { id: "img-free", digest: "sha256:f" },
      { id: "img-used", digest: "sha256:u", rmErr: "Error response from daemon: conflict: unable to remove repository reference" },
      { id: "img-broken", digest: "sha256:x", rmErr: "Error: storage driver failed" },
    ],
  });
  const out = await w.run();
  expect(w.order().filter((c) => c.startsWith("docker image rm"))).toEqual(["docker image rm img-tags", "docker image rm img-free", "docker image rm img-used", "docker image rm img-broken"]);
  expect(out.removedImages).toBe(1);
  expect(out.problems.join(" ")).toContain("storage driver failed");
  expect(out.problems.join(" ")).not.toContain("conflict");
});

test("an image a launch pulled and no container names yet is kept until its marker goes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-preparing-"));
  const dir = join(root, "preparing");
  const lock = join(root, "preparing.lock");
  mkdirSync(dir);
  writeFileSync(join(dir, "a1.prep"), "");
  const images: Image[] = [{ id: "img-unused", digest: "sha256:unused" }];
  const held = world([], { level: "tight", images, preparing: { dir, lock } });
  const out = await held.run();
  expect(held.order().some((c) => c.startsWith("docker image rm"))).toBe(false);
  expect(out.removedImages).toBe(0);
  expect(out.problems).toEqual([]);

  // The launch's containers exist and its marker is gone: the same sweep takes the image.
  rmSync(join(dir, "a1.prep"));
  const free = world([], { level: "tight", images, preparing: { dir, lock } });
  const done = await free.run();
  expect(free.order().filter((c) => c.startsWith("docker image rm"))).toEqual(["docker image rm img-unused"]);
  expect(done.removedImages).toBe(1);
  rmSync(root, { recursive: true, force: true });
});

test("preparation markers that cannot be read keep the images rather than risk one a launch needs", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-preparing-bad-"));
  // A file where the marker folder belongs: the read fails, and an unknown preparation is not a missing one.
  writeFileSync(join(root, "preparing"), "");
  const w = world([], { level: "tight", images: [{ id: "img-unused", digest: "sha256:unused" }], preparing: { dir: join(root, "preparing"), lock: join(root, "preparing.lock") } });
  const out = await w.run();
  expect(w.order().some((c) => c.startsWith("docker image rm"))).toBe(false);
  expect(out.problems).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});
