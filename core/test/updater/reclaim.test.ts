import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Paths, dockerHost, wire } from "../../src/updater/index.ts";
import { h, manifest, source } from "./world.ts";

// The host's prune (`Host.prune`: the update's settle rung and the reserve rung of the reclaim ladder) over a fake Docker.
type Exec = NonNullable<Parameters<typeof dockerHost>[0]["exec"]>;
type Result = Awaited<ReturnType<Exec>>;
type Level = "settle" | "reserve";
type Image = { id: string; digest: string; labels?: Record<string, string>; created?: string; tagged?: string; tags?: string[]; rmErr?: string; classic?: boolean; boxed?: boolean };
const NOW = Date.parse("2026-12-09T08:00:00Z");
const ago = (hours: number) => new Date(NOW - hours * 60 * 60_000).toISOString();

function world(o: { fail?: string[]; images?: Image[]; keep?: string[]; data?: string } = {}) {
  const calls: string[][] = [];
  const fail = (what: string) => (o.fail ?? []).includes(what);
  // What removing references by name did: the classic store's digest references go alone, leaving the tags.
  const unpinned = new Set<string>();
  const gone = new Set<string>();
  const run: Exec = async (argv): Promise<Result> => {
    calls.push(argv);
    const k = argv.slice(0, 2).join(" ");
    if (argv[0] === "timeout") return fail("cache") ? { code: 1, out: "", err: "daemon busy" } : { code: 0, out: "", err: "" };
    if (k === "docker ps") return { code: 0, out: (o.images ?? []).some((i) => i.boxed && argv.includes(`ancestor=${i.id}`)) ? "box1\n" : "", err: "" };
    if (k === "docker image") {
      if (fail("image")) return { code: 1, out: "", err: "image step failed" };
      if (argv.includes("ls")) return { code: 0, out: (o.images ?? []).flatMap((i) => (i.tags ?? ["<none>:<none>"]).map((t) => JSON.stringify({ ID: i.id, Digest: i.digest, Repository: t.split(":")[0], Tag: t.split(":")[1] }))).join("\n"), err: "" };
      if (argv.includes("inspect")) {
        const img = o.images?.find((x) => x.id === argv.at(-1) && !gone.has(x.id));
        // A digest reference per repository the image is tagged in, as Docker's containerd store reports them.
        if (img && argv.some((a) => a.includes(".RepoDigests"))) return { code: 0, out: JSON.stringify({ tags: img.tags ?? [], digests: unpinned.has(img.id) ? [] : [...new Set((img.tags ?? []).map((t) => `${t.split(":")[0]}@${img.digest}`))] }), err: "" };
        return img ? { code: 0, out: JSON.stringify({ labels: img.labels ?? null, created: img.created ?? ago(100), tagged: img.tagged ?? "0001-01-01T00:00:00Z" }), err: "" } : { code: 1, out: "", err: "Error: No such image" };
      }
      if (argv.includes("rm")) {
        // Docker refuses an id with several references, used or not.
        if (o.images?.some((x) => x.id === argv.at(-1) && (x.tags?.length ?? 0) > 1 && !x.rmErr?.includes("being used"))) return { code: 1, out: "", err: "Error response from daemon: conflict: unable to delete (must be forced) - image is referenced in multiple repositories" };
        const bad = o.images?.find((x) => x.rmErr && (argv.includes(x.id) || (x.tags ?? []).some((t) => argv.includes(t) || argv.includes(`${t.split(":")[0]}@${x.digest}`))));
        if (bad) return { code: 1, out: "", err: bad.rmErr ?? "" };
        for (const x of o.images ?? []) {
          if (x.classic && argv.includes(`${x.tags?.[0]?.split(":")[0]}@${x.digest}`)) unpinned.add(x.id);
          else if ((x.tags ?? []).some((t) => argv.includes(t) || argv.includes(`${t.split(":")[0]}@${x.digest}`))) gone.add(x.id);
        }
        return { code: 0, out: "", err: "" };
      }
    }
    return { code: 0, out: "", err: "" };
  };
  const dir = o.data ?? mkdtempSync(join(tmpdir(), "ahq-reclaim-"));
  // The launcher's marker folder and its lock, as the launcher leaves them.
  mkdirSync(join(dir, "launcher"), { recursive: true });
  writeFileSync(join(dir, "launcher", "preparing.lock"), "", { flag: "a" });
  if (!o.data) mkdirSync(join(dir, "launcher", "preparing"), { recursive: true });
  const host = dockerHost({ packages: async () => undefined, paths: { ...Paths, data: dir }, exec: run, now: () => NOW, compose: ["docker", "compose"], state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), disabled: async () => undefined, verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  // The release manifests' digests: what the current and previous releases' images keep.
  const keep = (o.keep ?? ["sha256:current"]).map((d, i) => manifest({ images: { ...manifest().images, [`k${i}`]: `ghcr.io/aiden-hq/k${i}@${d}` } }));
  return { calls, dir, run: (level: Level = "reserve") => host.prune(keep, level === "settle" ? { cache: false } : {}).then(() => [] as string[], (e: Error) => e.message.split("; ")), order: () => calls.map((c) => c.join(" ")) };
}

// No sweep prunes a volume, system or container wholesale, nor removes one by force.
const expectNothingForced = (order: string[]) => {
  expect(order.some((c) => /volume\s+prune|system\s+prune|container\s+prune/.test(c))).toBe(false);
  expect(order.some((c) => c.startsWith("docker rm") && / -[a-z]*[fv]/.test(c))).toBe(false);
};

const removed = (order: string[]) => order.filter((c) => c.startsWith("docker image rm ")).map((c) => c.slice(16));

test("each level of the ladder removes unused images but the release ones, and asks the build cache what its row says", async () => {
  const images: Image[] = [{ id: "img-100h", digest: "sha256:old", created: ago(100) }, { id: "img-10h", digest: "sha256:recent", created: ago(10) }, { id: "img-release", digest: "sha256:current", created: ago(500) }];
  const ran = async (level: Level) => {
    const w = world({ images });
    const problems = await w.run(level);
    return { images: removed(w.order()), cache: w.order().filter((c) => c.startsWith("timeout ")).map((c) => c.split(" -af")[1]?.trim() ?? ""), problems };
  };
  expect(await ran("settle")).toEqual({ images: ["img-100h", "img-10h"], cache: [], problems: [] });
  expect(await ran("reserve")).toEqual({ images: ["img-100h", "img-10h"], cache: ["--filter until=168h", "--max-used-space 20GB"], problems: [] });
});

test("the current and previous releases' images and app-built ones stay, whatever their age, and no volume is ever pruned", async () => {
  const w = world({
    keep: ["sha256:current", "sha256:previous"],
    images: [
      { id: "img-current", digest: "sha256:current" },
      // The previous release's images were built long before the upgrade: a rollback still needs them.
      { id: "img-previous", digest: "sha256:previous", created: ago(24 * 30) },
      // A dev build's image exists only here: its id is the digest the manifest names.
      { id: "sha256:current", digest: "<none>" },
      { id: "img-app", digest: "sha256:app", labels: { "aidenhq.app-image": "shop" } },
      // An earlier release's computer image, still carrying the label it was built with.
      { id: "img-computer", digest: "sha256:computer", labels: { "aidenhq.keep": "true" } },
    ],
  });
  expect(await w.run()).toEqual([]);
  expect(removed(w.order())).toEqual(["img-computer"]);
  expect(w.order().some((c) => c.includes("image prune"))).toBe(false);
  expectNothingForced(w.order());
});

test("a failed step is told with its cause and the others still run", async () => {
  const w = world({ fail: ["image", "cache"] });
  const problems = (await w.run()).join(" ");
  expect(problems).toContain("listing images: image step failed");
  expect(problems).toContain("pruning the week's unused build cache failed (1): daemon busy");
});

test("images go by id, one with several references by each; one a container uses stays quietly, and any other refusal is told", async () => {
  const w = world({
    images: [
      { id: "img-tags", digest: "sha256:t", tags: ["app:a", "app:b", "other:c"] },
      { id: "img-classic", digest: "sha256:c", tags: ["c:a", "d:b"], classic: true },
      { id: "img-free", digest: "sha256:f" },
      // The classic store can refuse for the several names before it mentions the stopped container.
      { id: "img-boxed", digest: "sha256:b", tags: ["b:a", "e:b"], classic: true, boxed: true },
      { id: "img-used", digest: "sha256:u", tags: ["u:a", "u:b"], rmErr: "Error response from daemon: conflict: unable to delete (must be forced) - image is being used by stopped container 0a1b" },
      { id: "img-stuck", digest: "sha256:s", tags: ["s:a", "s:b"], rmErr: "Error response from daemon: conflict: unable to delete (must be forced) - image is referenced in multiple repositories" },
      { id: "img-broken", digest: "sha256:x", rmErr: "Error: storage driver failed" },
    ],
  });
  const problems = await w.run();
  expect(removed(w.order())).toEqual(["img-tags", "app@sha256:t other@sha256:t", "img-classic", "c@sha256:c d@sha256:c", "c:a d:b", "img-free", "img-boxed", "img-used", "img-stuck", "s@sha256:s", "img-broken"]);
  expect(problems.filter((p) => p.startsWith("removing image"))).toEqual([expect.stringContaining("img-stuck"), expect.stringContaining("storage driver failed")]);
});

test("an image a launch pulled and no container names yet is kept until its marker goes", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-preparing-"));
  const dir = join(root, "launcher", "preparing");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a1.prep"), "");
  const images: Image[] = [{ id: "img-unused", digest: "sha256:unused" }];
  const held = world({ images, data: root });
  expect(await held.run()).toEqual([]);
  expect(removed(held.order())).toEqual([]);

  // The launch's containers exist and its marker is gone: the same sweep takes the image.
  rmSync(join(dir, "a1.prep"));
  const free = world({ images, data: root });
  expect(await free.run()).toEqual([]);
  expect(removed(free.order())).toEqual(["img-unused"]);
  rmSync(root, { recursive: true, force: true });
});

test("preparation markers that cannot be read keep the images rather than risk one a launch needs", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahq-preparing-bad-"));
  // A file where the marker folder belongs: the read fails, and an unknown preparation is not a missing one.
  mkdirSync(join(root, "launcher"), { recursive: true });
  writeFileSync(join(root, "launcher", "preparing"), "");
  const w = world({ images: [{ id: "img-unused", digest: "sha256:unused" }], data: root });
  expect(await w.run()).toEqual([]);
  expect(removed(w.order())).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});

// The health loop's routine (every four hours) and tight (the disk alert's) rungs, through wire's reclaim over a fake Docker.
type Box = { id: string; running?: boolean; finishedAt?: string; labels?: Record<string, string>; restarted?: boolean };
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60_000).toISOString();
const CURRENT = `sha256:${h("a")}`;

function rungWorld(boxes: Box[], images: Image[], o: { manifest?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahq-rung-"));
  const paths = { ...Paths, opt: join(dir, "opt"), data: join(dir, "data"), secrets: join(dir, "secrets"), dumps: join(dir, "dumps"), run: join(dir, "run") };
  mkdirSync(join(paths.data, "launcher", "preparing"), { recursive: true });
  mkdirSync(paths.opt, { recursive: true });
  if (o.manifest !== false) writeFileSync(join(paths.opt, "manifest.json"), `${JSON.stringify(manifest())}\n`);
  const calls: string[] = [];
  const seen = new Set<string>();
  const exec: Exec = async (argv): Promise<Result> => {
    calls.push(argv.join(" "));
    const k = argv.slice(0, 2).join(" ");
    const ok = (out = "") => ({ code: 0, out, err: "" });
    if (k === "docker ps") return ok(boxes.filter((b) => argv.includes("--filter") ? b.labels?.["aidenhq.oneoff"] === "1" : true).map((b) => b.id).join("\n"));
    if (k === "docker inspect") {
      const id = argv.at(-1) ?? "";
      const b = boxes.find((x) => x.id === id);
      if (!b) return { code: 1, out: "", err: `Error: No such object: ${id}` };
      if (b.restarted && seen.has(id)) return ok("true|0001-01-01T00:00:00Z|||");
      seen.add(id);
      const l = b.labels ?? {};
      return ok(`${b.running ?? false}|${b.finishedAt ?? "0001-01-01T00:00:00Z"}|${l["com.docker.compose.service"] ?? ""}|${l["aidenhq.computer"] ?? ""}|${l["aidenhq.sandbox"] ?? ""}`);
    }
    if (k === "docker image" && argv.includes("ls")) return ok(images.map((i) => JSON.stringify({ ID: i.id, Digest: i.digest, Repository: "<none>", Tag: "<none>" })).join("\n"));
    if (k === "docker image" && argv.includes("inspect")) {
      const img = images.find((x) => x.id === argv.at(-1));
      return img ? ok(JSON.stringify({ labels: img.labels ?? null, created: img.created ?? hoursAgo(100), tagged: img.tagged ?? "0001-01-01T00:00:00Z" })) : { code: 1, out: "", err: "no such image" };
    }
    return ok();
  };
  const w = wire({ paths, dir, source: source(), say: () => {}, exec });
  return { w, dir, calls, removedBoxes: () => calls.filter((c) => c.startsWith("docker rm ")).map((c) => c.slice(10)), removedImages: () => calls.filter((c) => c.startsWith("docker image rm ")).map((c) => c.slice(16)), cache: () => calls.filter((c) => c.startsWith("timeout ")).map((c) => c.split(" -af")[1]?.trim() ?? "") };
}
const oneoff = { "aidenhq.oneoff": "1" };

test("each rung removes what its row says, and keeps the release images at every level", async () => {
  const boxes: Box[] = [{ id: "day-old", finishedAt: hoursAgo(30), labels: oneoff }, { id: "hour-old", finishedAt: hoursAgo(2), labels: oneoff }];
  const images: Image[] = [{ id: "img-100h", digest: "sha256:old", created: hoursAgo(100) }, { id: "img-10h", digest: "sha256:recent", created: hoursAgo(10) }, { id: "img-release", digest: CURRENT, created: hoursAgo(500) }];
  const routine = rungWorld(boxes, images);
  await routine.w.reclaim("routine");
  expect([routine.removedBoxes(), routine.removedImages(), routine.cache()]).toEqual([["day-old"], ["img-100h"], ["--filter until=168h", "--max-used-space 20GB"]]);
  const tight = rungWorld(boxes, images);
  await tight.w.reclaim("tight");
  expect([tight.removedBoxes(), tight.removedImages(), tight.cache()]).toEqual([["day-old", "hour-old"], ["img-100h", "img-10h"], [""]]);
  for (const w of [routine, tight]) expectNothingForced(w.calls);
});

test("the filter: only a one-off stopped over a day and owned by nobody goes, and one restarted between the reads is kept", async () => {
  const w = rungWorld(
    [
      { id: "running", running: true, finishedAt: hoursAgo(30), labels: oneoff },
      { id: "young", finishedAt: hoursAgo(2), labels: oneoff },
      { id: "old", finishedAt: hoursAgo(30), labels: oneoff },
      { id: "racy", finishedAt: hoursAgo(30), labels: oneoff, restarted: true },
      { id: "service", finishedAt: hoursAgo(30), labels: { ...oneoff, "com.docker.compose.service": "warehouse" } },
      { id: "computer", finishedAt: hoursAgo(30), labels: { ...oneoff, "aidenhq.computer": "1" } },
      { id: "sandbox", finishedAt: hoursAgo(30), labels: { ...oneoff, "aidenhq.sandbox": "job-9" } },
      { id: "never", labels: oneoff },
      // Not labelled aidenhq.oneoff: a container someone started by hand. The sweep never reaches it.
      { id: "handmade", finishedAt: hoursAgo(30) },
    ],
    [],
  );
  await w.w.reclaim("routine");
  expect(w.removedBoxes()).toEqual(["old"]);
});

test("the tight sweep takes a one-off stopped a minute ago but keeps owned and running ones, release and app-built images, and one a launch just pulled", async () => {
  const w = rungWorld(
    [
      { id: "young", finishedAt: new Date(Date.now() - 60_000).toISOString(), labels: oneoff },
      { id: "running", running: true, finishedAt: hoursAgo(30), labels: oneoff },
      { id: "sandbox", finishedAt: hoursAgo(0.02), labels: { ...oneoff, "aidenhq.sandbox": "job-9" } },
    ],
    [
      { id: "img-current", digest: CURRENT },
      { id: "img-app", digest: "sha256:app", labels: { "aidenhq.app-image": "shop" } },
      { id: "img-unused", digest: "sha256:unused" },
      // Built months ago, pulled by the launcher a minute ago for an app it is about to start: in use by nothing yet, and kept.
      { id: "img-pulled", digest: "sha256:pulled", created: hoursAgo(24 * 90), tagged: hoursAgo(0.02) },
    ],
  );
  await w.w.reclaim("tight");
  expect(w.removedBoxes()).toEqual(["young"]);
  expect(w.removedImages()).toEqual(["img-unused"]);
  expectNothingForced(w.calls);
});

test("a sweep with no readable release manifest keeps every image", async () => {
  const w = rungWorld([], [{ id: "img-unused", digest: "sha256:unused" }], { manifest: false });
  const seen: string[] = [];
  const log = console.error;
  console.error = (...a: unknown[]) => void seen.push(a.join(" "));
  try {
    await w.w.reclaim("tight");
  } finally {
    console.error = log;
  }
  expect(w.removedImages()).toEqual([]);
  expect(seen.join(" ")).toContain("every image was kept");
});
