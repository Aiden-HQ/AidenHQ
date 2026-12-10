import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspected, renderReclaim, reclaimDocker, stoppedFor, type ReclaimDeps } from "../../src/updater/index.ts";
import type { Result } from "../../src/updater/index.ts";

type Box = { id: string; running?: boolean; finishedAt?: string; labels?: Record<string, string>; goneAfterFirstRead?: boolean };
type Image = { id: string; digest: string; labels?: Record<string, string>; created?: string; tagged?: string; tags?: string[]; rmErr?: string };
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-09T08:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 60 * 60_000).toISOString();

function world(boxes: Box[], o: { fail?: string[]; restarted?: string[]; deleted?: string[]; df?: [string, string]; dfFail?: boolean; tight?: boolean; keep?: string[] | null; images?: Image[]; preparing?: { dir: string; lock: string } } = {}) {
  const calls: string[][] = [];
  const seen = new Set<string>();
  const fail = (what: string) => (o.fail ?? []).includes(what);
  const run = async (argv: string[]): Promise<Result> => {
    calls.push(argv);
    const k = argv.slice(0, 2).join(" ");
    if (argv[0] === "timeout") return fail("image") ? { code: 1, out: "", err: "prune failed" } : { code: 0, out: (o.deleted ?? []).map((d) => `deleted: ${d}`).join("\n"), err: "" };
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
    if (k === "docker system") {
      if (o.dfFail) return { code: 1, out: "", err: "df failed" };
      const [before, after] = o.df ?? ["10GB", "10GB"];
      const size = calls.filter((c) => c.slice(0, 2).join(" ") === "docker system").length > 1 ? after : before;
      return { code: 0, out: JSON.stringify({ Type: "Images", Size: size }), err: "" };
    }
    return { code: 0, out: "", err: "" };
  };
  // The release manifests' digests, as wire.ts reads them; `null` is a manifest that could not be read.
  const keep = o.keep === null ? undefined : (o.keep ?? ["sha256:current"]);
  const deps: ReclaimDeps = { run, now: () => NOW, ...(o.tight ? { tight: true } : {}), ...(keep ? { keep } : {}), ...(o.preparing ? { preparing: o.preparing } : {}) };
  return { calls, run: () => reclaimDocker(deps), order: () => calls.map((c) => c.join(" ")) };
}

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
  expect(out.removed_containers).toBe(1);
  expect(out.problems).toEqual([]);
  expect(out.last_success).not.toBeNull();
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
  expect(out.removed_containers).toBe(1);
  // The second inspect of "old" is the re-check, so a restarted one costs its own two reads.
  expect(racy.order().filter((c) => c.includes("racy")).length).toBe(2);

  // One that vanished between the listing and the read is nobody's problem: not removed, not a failure.
  const vanished = world([{ id: "gone", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" }, goneAfterFirstRead: true }]);
  const away = await vanished.run();
  expect(vanished.order().some((c) => c.startsWith("docker rm"))).toBe(false);
  expect(away.problems).toEqual([]);
  expect(away.removed_containers).toBe(0);

  const unreadable = world([{ id: "bad", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } }], { fail: ["inspect-bad"] });
  const bad = await unreadable.run();
  expect(unreadable.order().some((c) => c.startsWith("docker rm"))).toBe(false);
  expect(bad.problems.join(" ")).toContain("bad");
  expect(bad.last_success).toBeNull();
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
  expect(out.removed_images).toBe(2);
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
    tight: true,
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
  expect(out.removed_containers).toBe(1);
  // Current and previous release images, and anything labelled aidenhq.keep, stay; the unused one goes with no age filter.
  expect(w.order().filter((c) => c.startsWith("docker image rm"))).toEqual(["docker image rm img-unused"]);
  expect(out.removed_images).toBe(1);
  expect(w.order().some((c) => c.includes("image prune"))).toBe(false);
  expect(out.problems).toEqual([]);
  expect(w.order().some((c) => /volume\s+prune|system\s+prune|container\s+prune/.test(c))).toBe(false);
  expect(w.order().some((c) => c.startsWith("docker rm") && / -[a-z]*[fv]/.test(c))).toBe(false);
});

test("a sweep with no manifest keep set keeps every image and tells it", async () => {
  const w = world([], { tight: true, keep: null, images: [{ id: "img-unused", digest: "sha256:unused" }] });
  const out = await w.run();
  expect(w.order().some((c) => c.startsWith("docker image rm"))).toBe(false);
  expect(out.removed_images).toBe(0);
  expect(out.problems.join(" ")).toContain("every image was kept");
  expect(out.last_success).toBeNull();
});

test("a failed step is told with its cause and the others still run; bytes are only reported when both reads worked", async () => {
  const w = world([{ id: "old", finishedAt: ago(30), labels: { "aidenhq.oneoff": "1" } }], { fail: ["image"], df: ["10GB", "4GB"] });
  const out = await w.run();
  expect(w.order().some((c) => c === "docker rm old")).toBe(true);
  expect(out.problems.join(" ")).toContain("pruning the images");
  expect(out.removed_containers).toBe(1);
  expect(out.reclaimed_bytes).toBe(6e9);
  // A failed run never claims success.
  expect(out.last_success).toBeNull();

  const noDf = world([], { fail: ["ps"], dfFail: true });
  const none = await noDf.run();
  expect(none.problems.join(" ")).toContain("one-off");
  expect(none.reclaimed_bytes).toBeNull();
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

test("reclaim.prom writes the last run and its counts, and unknown values are omitted rather than zeroed", () => {
  const text = renderReclaim({ last_run: 100, last_success: 100, removed_containers: 2, removed_images: 3, reclaimed_bytes: 5e9 });
  expect(text).toContain("aidenhq_docker_reclaim_ok 1");
  expect(text).toContain("aidenhq_docker_reclaim_last_run_timestamp_seconds 100");
  expect(text).toContain("aidenhq_docker_reclaim_removed_images 3");
  expect(text).toContain("aidenhq_docker_reclaim_reclaimed_bytes 5000000000");
  const failed = renderReclaim({ last_run: 200, last_success: 100, removed_containers: 0, removed_images: 0, reclaimed_bytes: null });
  expect(failed).toContain("aidenhq_docker_reclaim_ok 0");
  expect(failed).toContain("aidenhq_docker_reclaim_last_success_timestamp_seconds 100");
  expect(failed).not.toMatch(/^aidenhq_docker_reclaim_reclaimed_bytes/m);
  expect(renderReclaim(null)).toContain("aidenhq_docker_reclaim_ok 0");
  expect(renderReclaim(null)).not.toMatch(/^aidenhq_docker_reclaim_last_run_timestamp/m);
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
  expect(out.removed_images).toBe(1);
  expect(out.problems.join(" ")).toContain("storage driver failed");
  expect(out.problems.join(" ")).not.toContain("conflict");
  expect(out.last_success).toBeNull();
});

test("an image a launch pulled and no container names yet is kept until its marker goes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-preparing-"));
  const dir = join(root, "preparing");
  const lock = join(root, "preparing.lock");
  mkdirSync(dir);
  writeFileSync(join(dir, "a1.prep"), "");
  const images: Image[] = [{ id: "img-unused", digest: "sha256:unused" }];
  const held = world([], { tight: true, images, preparing: { dir, lock } });
  const out = await held.run();
  expect(held.order().some((c) => c.startsWith("docker image rm"))).toBe(false);
  expect(out.removed_images).toBe(0);
  expect(out.problems).toEqual([]);

  // The launch's containers exist and its marker is gone: the same sweep takes the image.
  rmSync(join(dir, "a1.prep"));
  const free = world([], { tight: true, images, preparing: { dir, lock } });
  const done = await free.run();
  expect(free.order().filter((c) => c.startsWith("docker image rm"))).toEqual(["docker image rm img-unused"]);
  expect(done.removed_images).toBe(1);
  rmSync(root, { recursive: true, force: true });
});

test("preparation markers that cannot be read keep the images rather than risk one a launch needs", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-preparing-bad-"));
  // A file where the marker folder belongs: the read fails, and an unknown preparation is not a missing one.
  writeFileSync(join(root, "preparing"), "");
  const w = world([], { tight: true, images: [{ id: "img-unused", digest: "sha256:unused" }], preparing: { dir: join(root, "preparing"), lock: join(root, "preparing.lock") } });
  const out = await w.run();
  expect(w.order().some((c) => c.startsWith("docker image rm"))).toBe(false);
  expect(out.problems).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});
