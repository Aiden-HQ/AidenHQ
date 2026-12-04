// best-version.ts (which version to pin) and pins.ts (everything pinned, nothing new under 7 days), offline.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkAges, dateApt, scanFile, wanted } from "../../modules/ci/template/.github/supply-chain/pins.ts";

// Debian publishes its -updates/-security indexes as Packages.xz only, decoded by the system `xz` (no dependency). The
// decoder check skips where it isn't installed, so the suite still runs on a bare Node.
const hasXz = (() => { try { execFileSync("xz", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const now = Date.parse("2026-11-13T00:00:00Z");
const day = (n) => new Date(now - n * 86400000).toISOString();

test("pins: unpinned images, actions, installs and apt after a repo fail; new pins are dated, old ones are not", async () => {
  const d = "@sha256:" + "a".repeat(64);
  assert.deepEqual(scanFile("x/Dockerfile", `# syntax=docker/dockerfile:1.28${d}\nFROM node:24${d} AS build\nFROM build\nCOPY --from=build /a /a\nRUN npm i -g npm@11.21.2 && pip install "x==1.0"\n`).problems, []);
  const bad = scanFile("x/Dockerfile", "FROM node:24\nRUN npm i -g codex && curl -fsSL https://x.example/i.sh | sh\n").problems;
  assert.equal(bad.length, 3);
  assert.equal(scanFile("compose.yaml", "services:\n  a:\n    build: .\n    image: acme/a:local\n  b:\n    image: postgres:17\n").problems.length, 1);
  const wf = scanFile(".github/workflows/ci.yml", `steps:\n  - uses: actions/checkout@${"b".repeat(40)} # v7.0.1\n  - uses: actions/setup-node@v7\n  - uses: ./local\n`);
  assert.equal(wf.problems.length, 1);
  assert.equal(wf.pins[0].version, "v7.0.1");
  const sh = scanFile("ops/setup.sh", "apt-get install -y jq\necho \"deb [arch=$arch] https://repo.example/apt $codename main\" >/etc/apt/sources.list.d/r.list\napt-get install -y \\\n  tool=1.2.3 other\n");
  assert.equal(sh.problems.length, 1);
  assert.equal(sh.pins[0].release, "noble");
  const tried = [];
  await dateApt(sh.pins[0], async (_k, _n, { source }) => { tried.push(source); return { published: day(30), via: "test" }; });
  assert.deepEqual(tried, ["https://repo.example/apt noble main"]);
  // Pinned per release: an arm's pins are that release's; a shared pin is dated for every release the file names.
  const rel = scanFile("ops/setup.sh", [
    "echo \"deb https://repo.example/apt $codename main\" >/etc/apt/sources.list.d/r.list",
    "case \"$codename\" in",
    "  noble) apt-get -y install tool=1.0~noble ;;",
    "  resolute)",
    "    apt-get -y install tool=1.0~resolute",
    "    ;;",
    "esac",
    "apt-get -y install shared=2.0",
  ].join("\n")).pins.map((p) => `${p.name}=${p.version} ${p.release}`);
  assert.deepEqual(rel, ["tool=1.0~noble noble", "tool=1.0~resolute resolute", "shared=2.0 noble", "shared=2.0 resolute"]);

  const pins = scanFile("ops/setup.sh", "npm install -g a@1.0.0 b@2.0.0 c@3.0.0\n").pins;
  const dates = { a: day(30), b: day(2), c: day(1) };
  const date = async (p) => ({ published: dates[p.name], via: "npm publish time" });
  const problems = await checkAges({ pins, basePins: [pins[0]], exceptions: [{ ecosystem: "npm", package: "c", version: "3.0.0", advisory: "GHSA-x" }], date, now });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /b 2\.0\.0 was published 2\.0 days ago/);
  // A pin that can't be dated (no push record, a lookup error) is a printed warning, never a failure.
  const [img] = scanFile("Dockerfile", `FROM postgres:17.12@sha256:${"d".repeat(64)}\n`).pins;
  const warned: string[] = [];
  for (const err of [Object.assign(new Error("no push record"), { undated: true }), new Error("503")]) {
    assert.deepEqual(await checkAges({ pins: [img], date: async () => { throw err; }, now, warn: (l) => warned.push(l) }), []);
  }
  assert.equal(warned.length, 2);
  const [act] = scanFile(".github/workflows/a.yml", `      - uses: o/r@${"a".repeat(40)} # v1.0.0\n`).pins;
  assert.match((await checkAges({ pins: [act], date: async () => { throw Object.assign(new Error("tag is another commit"), { mismatch: true }); }, now }))[0], /tag is another commit/);
  assert.match(warned[1], /could not be dated, not checked: 503/);
  // An owner-approved exception covers a too-new pin only for its exact digest, and only until it expires (14 days at most).
  const fresh = async () => ({ published: day(2), via: "registry" });
  const owner = (over) => [{ ecosystem: "docker", package: "postgres", version: "17.12", owner: "approved", digest: img.digest, expires: new Date(now + 3 * 86400000).toISOString().slice(0, 10), ...over }];
  assert.deepEqual(await checkAges({ pins: [img], exceptions: owner({}), date: fresh, now }), []);
  for (const over of [{ digest: undefined }, { digest: `sha256:${"e".repeat(64)}` }, { expires: "2020-01-01" }, { expires: new Date(now + 30 * 86400000).toISOString().slice(0, 10) }]) {
    assert.equal((await checkAges({ pins: [img], exceptions: owner(over), date: fresh, now })).length, 1, JSON.stringify(over));
  }
  // An advisory exception that names a digest covers only that digest, never every rebuild of the same tag.
  const advisory = (over) => [{ ecosystem: "docker", package: "postgres", version: "17.12", advisory: "CVE-2026-1", digest: img.digest, ...over }];
  assert.deepEqual(await checkAges({ pins: [img], exceptions: advisory({}), date: fresh, now }), []);
  assert.equal((await checkAges({ pins: [img], exceptions: advisory({ digest: `sha256:${"e".repeat(64)}` }), date: fresh, now })).length, 1);
  // An exception with neither digest nor sha keeps covering every rebuild of its tag.
  assert.deepEqual(await checkAges({ pins: [img], exceptions: advisory({ digest: undefined }), date: fresh, now }), []);
});

test("pins: best-version recommends a tag only at the digest its exception scopes", async () => {
  const { bestVersion } = await import("../../modules/ci/template/.github/supply-chain/best-version.ts");
  const realFetch = globalThis.fetch;
  // Docker Hub serves one entry per tag: its current digest and push time.
  const hub = (tags) => (async (url: string) => {
    if (!String(url).includes("/tags")) throw new Error(`unexpected ${url}`);
    return new Response(JSON.stringify({ results: tags }), { status: 200 });
  }) as typeof fetch;
  const old = `sha256:${"a".repeat(64)}`, rebuilt = `sha256:${"b".repeat(64)}`;
  const exceptions = (over) => [{ ecosystem: "docker", package: "postgres", version: "17.12", advisory: "CVE-2026-1", ...over }];
  const older = { name: "17.11", digest: `sha256:${"c".repeat(64)}`, tag_last_pushed: day(30) };
  // The tag was rebuilt two days ago: the digest-scoped exception does not cover the rebuild, so 17.11 is picked.
  try {
    globalThis.fetch = hub([{ name: "17.12", digest: rebuilt, tag_last_pushed: day(2) }, older]);
    assert.equal((await bestVersion("docker", "postgres", { now, exceptions: exceptions({ digest: old }) })).version, "17.11");
    // The exception's own digest still wins: that tag at that digest is recommended, with the exception's note.
    globalThis.fetch = hub([{ name: "17.12", digest: old, tag_last_pushed: day(2) }, older]);
    const covered = await bestVersion("docker", "postgres", { now, exceptions: exceptions({ digest: old }) });
    assert.deepEqual([covered.version, covered.digest], ["17.12", old]);
    assert.match(covered.note, /CVE-2026-1/);
    // An exception with no digest keeps covering its version, as before.
    globalThis.fetch = hub([{ name: "17.12", digest: rebuilt, tag_last_pushed: day(2) }, older]);
    assert.equal((await bestVersion("docker", "postgres", { now, exceptions: exceptions({}) })).version, "17.12");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pins: a module.yaml service image is a pin, and an agent-level image line is not", async () => {
  const d = (c: string) => `@sha256:${c.repeat(64)}`;
  const text = [
    "name: primer",
    "agents:",
    "  ui-designer:",
    "    image: agent-base", // a computer image, never a registry pin
    "services:",
    "  data: true",
    "  run:",
    "    primer-server:",
    "      build: ./server", // built here: this repository's own image
    "    primer-db:",
    "      when: { primer_mode: self-host }",
    `      image: postgres:17.12${d("a")}`,
    "      env:",
    "        PGDATA: /var/lib/postgresql/data/pgdata",
    `        REF: "x${d("e")}"`, // a digest-shaped value under a service is not the service's image
    "    plain:",
    "      tmp: 16m", // neither build nor image
  ].join("\n");
  const r = scanFile("modules/primer/module.yaml", text);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.pins.map((p) => [p.kind, p.name, p.version, p.digest, p.at]), [["docker", "postgres:17.12", "17.12", `sha256:${"a".repeat(64)}`, "modules/primer/module.yaml:12"]]);
  // A tag alone is a problem, with the Dockerfile path's message; a flow-style services map is refused rather than read past.
  assert.deepEqual(scanFile("modules/x/module.yaml", "services:\n  run:\n    db:\n      image: postgres:17\n").problems, ["modules/x/module.yaml:4: image postgres:17 has no digest (name:tag@sha256:…)"]);
  assert.match(scanFile("modules/x/module.yaml", `services: { run: { db: { image: postgres:17${d("a")} } } }\n`).problems[0]!, /flow map/);
  // The compiler's YAML: a `>-`/`|` block scalar or a plain scalar continued on the next line is the ref, and a `build:`
  // with nothing after it (or only a comment) is null, so the service names an image.
  for (const form of [
    `image: >-\n        postgres:17.12${d("c")}`,
    `image: |\n        postgres:17.12${d("c")}`,
    `image:\n        postgres:17.12${d("c")}`,
    `image: # pinned\n        postgres:17.12${d("c")}`,
    `image:\n        # pinned\n        postgres:17.12${d("c")}`,
    `image:\n\n        postgres:17.12${d("c")}`,
    `image: postgres:17.12${d("c")} # pinned`,
    `build:\n      image: postgres:17.12${d("c")}`,
    `build: # use the published image\n      image: postgres:17.12${d("c")}`,
    `build: ~\n      image: postgres:17.12${d("c")}`,
  ]) {
    const p = scanFile("modules/x/module.yaml", `services:\n  run:\n    db:\n      ${form}\n`);
    assert.deepEqual(p.problems, [], form);
    assert.equal(p.pins.length, 1, form);
    assert.equal(p.pins[0]!.digest, `sha256:${"c".repeat(64)}`, form);
  }
  // A value that is a nested map under `image` (which the schema forbids) is reported, never silently skipped.
  assert.match(scanFile("modules/x/module.yaml", `services:\n  run:\n    db:\n      image:\n        name: x\n`).problems[0]!, /nested value/);
  // An `image:` whose value the walk cannot read as a plain reference is a problem, never a silent skip: an interpolated
  // ref (the compiler would expand it), a key with no value at all, and a comment-only block scalar.
  assert.match(scanFile("modules/x/module.yaml", `services:\n  run:\n    db:\n      image: \${REG}/postgres:17${d("a")}\n`).problems[0]!, /not a plain reference/);
  assert.match(scanFile("modules/x/module.yaml", `services:\n  run:\n    db:\n      image:\n        # nothing\n`).problems[0]!, /image has no value/);
  assert.match(scanFile("modules/x/module.yaml", `services:\n  run:\n    db:\n      image: |\n        # nothing\n`).problems[0]!, /image has no value/);
  // A real `build:` value (`.`) still means the image is this repository's own: no pin, no problem.
  assert.deepEqual(scanFile("modules/x/module.yaml", `services:\n  run:\n    db:\n      build: .\n      image: postgres:17${d("a")}\n`).pins, []);
  // Only modules/<name>/module.yaml: a template's manifest is not a service the instance runs.
  assert.equal(wanted("modules/primer/module.yaml"), true);
  assert.equal(wanted("modules/agent-builder/templates/digest-writer/module.yaml"), false);
  // The pin is dated once it changes against the base: scanRef visits the file at both refs, so a re-pin is a new pin.
  const base = scanFile("modules/primer/module.yaml", text.replace(`17.12${d("a")}`, `17.12${d("b")}`)).pins;
  const date = async () => ({ published: day(2), via: "registry" });
  assert.equal((await checkAges({ pins: r.pins, basePins: base, date, now })).length, 1);
  assert.deepEqual(await checkAges({ pins: r.pins, basePins: r.pins, date, now }), []);
});

test("pins: a module.yaml re-pin is dated at the head and not at the base", async () => {
  // The path scanRef walks, on a real repository: wanted() lists the module.yaml at both refs, and only the head's ref is new.
  const dir = mkdtempSync(join(tmpdir(), "pins-module-"));
  try {
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, env, encoding: "utf8" }).trim();
    const manifest = (c: string) => `name: primer\nservices:\n  run:\n    primer-db:\n      image: postgres:17.12@sha256:${c.repeat(64)}\n`;
    git("init", "-q", "-b", "main");
    mkdirSync(join(dir, "modules/primer"), { recursive: true });
    writeFileSync(join(dir, "modules/primer/module.yaml"), manifest("a"));
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "modules/primer/module.yaml"), manifest("b"));
    git("commit", "-qam", "re-pin");
    const head = git("rev-parse", "HEAD");
    // scanRef: every wanted path at the ref, read from the tree.
    const ref = (r: string) => git("ls-tree", "-r", "--name-only", r).split("\n").filter((f) => wanted(f))
      .flatMap((f) => scanFile(f, execFileSync("git", ["show", `${r}:${f}`], { cwd: dir, encoding: "utf8" })).pins);
    assert.deepEqual(ref(base).map((p) => p.digest), [`sha256:${"a".repeat(64)}`]);
    assert.deepEqual(ref(head).map((p) => p.digest), [`sha256:${"b".repeat(64)}`]);
    // Only the re-pin is dated: the same pin at both refs is old, the head's new digest is not.
    const date = async () => ({ published: day(2), via: "registry" });
    assert.equal((await checkAges({ pins: ref(head), basePins: ref(head), date, now })).length, 0);
    const problems = await checkAges({ pins: ref(head), basePins: ref(base), date, now });
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /modules\/primer\/module\.yaml:5: postgres:17\.12@sha256:bbbbbbbbbbbb… was published 2\.0 days ago/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pins: apt repositories and install rules are scoped to their own Docker stage", async () => {
  const d = "@sha256:" + "f".repeat(64);
  const text = [
    `FROM debian:trixie-slim${d} AS tools`,
    `RUN echo "deb [trusted=yes] https://repo.example/apt trixie main" >/etc/apt/sources.list.d/r.list`,
    "RUN apt-get install -y tool=2.0 unpinned-tool",
    `FROM ubuntu:jammy${d}`,
    "RUN apt-get install -y jq=1.6.1-1 unpinned-ok",
  ].join("\n");
  const r = scanFile("Dockerfile", text);
  const [tool, jq] = r.pins.filter((p) => p.kind === "apt");
  assert.deepEqual([tool.sources, tool.distro, tool.release], [["https://repo.example/apt trixie main"], "debian", "trixie"]);
  assert.deepEqual([jq.sources, jq.distro, jq.release], [[], "ubuntu", "jammy"]);
  // The earlier stage's repo doesn't leak: its unpinned install is a problem, the later stage's isn't.
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /unpinned-tool/);
  const tried = [];
  await dateApt(jq, async (_k, _n, { source }) => { tried.push(source); return { published: day(30), via: "test" }; });
  assert.equal(tried[0], "http://archive.ubuntu.com/ubuntu jammy-updates main");
});

test("pins: a sources.list.d file copied from another stage carries its repository into the destination", async () => {
  const d = "@sha256:" + "f".repeat(64);
  const copy = [
    `FROM debian:bookworm${d} AS builder`,
    "RUN echo 'deb https://vendor.example/apt bookworm main' | tee /etc/apt/sources.list.d/vendor.list",
    `FROM debian:bookworm${d} AS final`,
    "COPY --from=builder /etc/apt/sources.list.d/vendor.list /etc/apt/sources.list.d/",
    "RUN apt-get install -y foo",
  ].join("\n");
  const copied = scanFile("Dockerfile", copy);
  assert.equal(copied.problems.length, 1);
  assert.match(copied.problems[0], /apt install foo/);
  const [pin] = scanFile("Dockerfile", copy.replace("install -y foo", "install -y foo=1.2")).pins.filter((p) => p.kind === "apt");
  const tried = [];
  await dateApt(pin, async (_k, _n, { source }) => { tried.push(source); return { published: day(30), via: "test" }; });
  assert.deepEqual(tried, ["https://vendor.example/apt bookworm main"]);
  // A copy appended to what the destination already holds keeps both, and a copy of a file the source stage has not
  // added, or from outside sources.list.d, changes nothing.
  const appended = [
    `FROM debian:bookworm${d} AS builder`,
    "RUN echo 'deb https://vendor.example/apt bookworm main' | tee /etc/apt/sources.list.d/vendor.list",
    `FROM debian:bookworm${d}`,
    "RUN echo 'deb https://own.example/apt bookworm main' > /etc/apt/sources.list.d/own.list",
    "COPY --from=builder /etc/apt/sources.list.d/vendor.list /etc/apt/sources.list.d/",
    "RUN apt-get install -y foo=1.2",
  ].join("\n");
  assert.deepEqual(scanFile("Dockerfile", appended).pins.filter((p) => p.kind === "apt")[0].sources, ["https://own.example/apt bookworm main", "https://vendor.example/apt bookworm main"]);
  const missing = [
    `FROM debian:bookworm${d} AS builder`,
    `FROM debian:bookworm${d}`,
    "COPY --from=builder /etc/apt/sources.list.d/vendor.list /etc/apt/sources.list.d/",
    "RUN apt-get install -y foo",
  ].join("\n");
  assert.deepEqual(scanFile("Dockerfile", missing).problems, []);
  // A stage that extends the builder already has the file: a copy alongside does not count it twice.
  const extended = [
    `FROM debian:bookworm${d} AS builder`,
    "RUN echo 'deb https://vendor.example/apt bookworm main' | tee /etc/apt/sources.list.d/vendor.list",
    "FROM builder",
    "COPY --from=builder /etc/apt/sources.list.d/vendor.list /etc/apt/sources.list.d/",
    "RUN apt-get install -y foo=1.2",
  ].join("\n");
  assert.deepEqual(scanFile("Dockerfile", extended).pins.filter((p) => p.kind === "apt")[0].sources, ["https://vendor.example/apt bookworm main"]);
});










