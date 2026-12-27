// best-version.ts (which version to pin) and pins.ts (everything pinned, nothing new under 7 days), offline.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readExceptions } from "../.github/supply-chain/best-version.ts";
import { checkAges, dateApt, scanFile, scanRef, wanted, type Pin } from "../.github/supply-chain/pins.ts";

// Debian publishes its -updates/-security indexes as Packages.xz only, decoded by the system `xz` (no dependency). The
// decoder check skips where it isn't installed, so the suite still runs on a bare Node.
const hasXz = (() => { try { execFileSync("xz", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const now = Date.parse("2026-11-13T00:00:00Z");
const day = (n: number) => new Date(now - n * 86400000).toISOString();

test("pins: unpinned images, actions, installs and undeclared apt pins fail; new pins are dated, old ones are not", async () => {
  const d = "@sha256:" + "a".repeat(64);
  assert.deepEqual(scanFile("x/Dockerfile", `# syntax=docker/dockerfile:1.28${d}\nFROM node:24${d} AS build\nFROM build\nCOPY --from=build /a /a\nRUN npm i -g npm@11.21.2 && pip install "x==1.0"\n`).problems, []);
  const bad = scanFile("x/Dockerfile", "FROM node:24\nRUN npm i -g codex && curl -fsSL https://x.example/i.sh | sh\n").problems;
  assert.equal(bad.length, 3);
  assert.equal(scanFile("compose.yaml", "services:\n  a:\n    build: .\n    image: acme/a:local\n  b:\n    image: postgres:17\n").problems.length, 1);
  const wf = scanFile(".github/workflows/ci.yml", `steps:\n  - uses: actions/checkout@${"b".repeat(40)} # v7.0.1\n  - uses: actions/setup-node@v7\n  - uses: ./local\n`);
  assert.equal(wf.problems.length, 1);
  assert.equal(wf.pins[0]?.version, "v7.0.1");
  // A release download tagged by a variable the file sets is the pin of that value.
  const viaVar = scanFile("ops/lib/tool.sh", 'TOOL_VERSION=1.2.3\ncurl -fsSL -o f "https://github.com/acme/tool/releases/download/tool-v$TOOL_VERSION/f"\n');
  assert.deepEqual(viaVar.pins.map((p) => [p.kind, p.package, p.version]), [["github-release", "acme/tool", "tool-v1.2.3"]]);
  // A GitHub tag archive is a release pin too; a branch archive is not.
  const archive = scanFile("x/Dockerfile", `FROM alpine:3.25@sha256:${"a".repeat(64)}\nRUN curl -fsSL -o t.tgz "https://github.com/acme/tool/archive/refs/tags/v1.2.3.tar.gz" && curl -fsSL -o z.zip https://github.com/acme/tool/archive/refs/tags/v1.2.4.zip; curl -fsSL -o b.tgz https://github.com/acme/tool/archive/refs/heads/v9.9.9.tar.gz\n`);
  assert.deepEqual(archive.pins.filter((p) => p.kind === "github-release").map((p) => [p.kind, p.package, p.version]), [["github-release", "acme/tool", "v1.2.3"], ["github-release", "acme/tool", "v1.2.4"]]);
  const archiveVar = scanFile("ops/tool.sh", 'TAG=2.0.0\ncurl -fsSLo t.tgz "https://github.com/acme/tool/archive/refs/tags/v$TAG.tar.gz"\n');
  assert.deepEqual(archiveVar.pins.map((p) => [p.kind, p.package, p.version]), [["github-release", "acme/tool", "v2.0.0"]]);
  // An apt pin is dated from the sources declared above it; none declared is an error that says which line to add.
  const sh = scanFile("ops/setup.sh", [
    "apt-get install -y jq",
    "# apt-source: https://repo.example/apt noble main",
    "apt-get install -y \\",
    "  tool=1.2.3",
  ].join("\n"));
  assert.deepEqual(sh.problems, []);
  const tried: (string | undefined)[] = [];
  await dateApt(sh.pins[0]!, async (_k, _n, opts) => { tried.push(opts?.source); return { published: day(30), via: "test" }; });
  assert.deepEqual(tried, ["https://repo.example/apt noble main"]);
  assert.match(scanFile("ops/setup.sh", "# apt-source: https://repo.example/apt noble main\napt-get install -y tool=1.2.3 other\n").apt[0] ?? "", /apt install other after an apt repository is declared or added/);
  assert.match(scanFile("ops/setup.sh", "# apt-source: debian\n").apt[0] ?? "", /neither `<debian\|ubuntu> <suite>` nor/);
  const bare = scanFile("x/Dockerfile", `FROM node:24-bookworm-slim@sha256:${"a".repeat(64)}\nRUN apt-get install -y tool=1.2.3\n`);
  assert.deepEqual(bare.pins.filter((p) => p.kind === "apt"), []);
  assert.deepEqual(bare.problems, []); // a module's image build reads `problems` only: its apt sources are CI's
  assert.match(bare.apt[0] ?? "", /x\/Dockerfile:2: apt pin tool=1\.2\.3 declares no source: add a line above it, `# apt-source: debian bookworm`/);

  const pins = scanFile("ops/setup.sh", "npm install -g a@1.0.0 b@2.0.0 c@3.0.0\n").pins;
  const dates: Record<string, string> = { a: day(30), b: day(2), c: day(1) };
  const date = async (p: Pin) => ({ published: dates[p.name]!, via: "npm publish time" });
  const problems = await checkAges({ pins, basePins: [pins[0]!], exceptions: [{ ecosystem: "npm", package: "c", version: "3.0.0", advisory: "GHSA-x" }], date, now });
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? "", /b 2\.0\.0 was published 2\.0 days ago/);
  // A pin that can't be dated (no push record, a lookup error) is a printed warning, never a failure.
  const img = scanFile("Dockerfile", `FROM postgres:17.12@sha256:${"d".repeat(64)}\n`).pins[0]!;
  const warned: string[] = [];
  for (const err of [Object.assign(new Error("no push record"), { undated: true }), new Error("503")]) {
    assert.deepEqual(await checkAges({ pins: [img], date: async () => { throw err; }, now, warn: (l) => warned.push(l) }), []);
  }
  assert.equal(warned.length, 2);
  const act = scanFile(".github/workflows/a.yml", `      - uses: o/r@${"a".repeat(40)} # v1.0.0\n`).pins[0]!;
  assert.match((await checkAges({ pins: [act], date: async () => { throw Object.assign(new Error("tag is another commit"), { mismatch: true }); }, now }))[0] ?? "", /tag is another commit/);
  assert.match(warned[1] ?? "", /could not be dated, not checked: 503/);
  // An owner-approved exception covers a too-new pin only for its exact digest, and only until it expires (14 days at most).
  const fresh = async () => ({ published: day(2), via: "registry" });
  const owner = (over: Record<string, string | undefined>) => [{ ecosystem: "docker", package: "postgres", version: "17.12", owner: "approved", digest: img.digest, expires: new Date(now + 3 * 86400000).toISOString().slice(0, 10), ...over }];
  assert.deepEqual(await checkAges({ pins: [img], exceptions: owner({}), date: fresh, now }), []);
  for (const over of [{ digest: undefined }, { digest: `sha256:${"e".repeat(64)}` }, { expires: "2020-01-01" }, { expires: new Date(now + 30 * 86400000).toISOString().slice(0, 10) }]) {
    assert.equal((await checkAges({ pins: [img], exceptions: owner(over), date: fresh, now })).length, 1, JSON.stringify(over));
  }
  // An advisory exception that names a digest covers only that digest, never every rebuild of the same tag.
  const advisory = (over: Record<string, string | undefined>) => [{ ecosystem: "docker", package: "postgres", version: "17.12", advisory: "CVE-2026-1", digest: img.digest, ...over }];
  assert.deepEqual(await checkAges({ pins: [img], exceptions: advisory({}), date: fresh, now }), []);
  assert.equal((await checkAges({ pins: [img], exceptions: advisory({ digest: `sha256:${"e".repeat(64)}` }), date: fresh, now })).length, 1);
  // An exception with neither digest nor sha keeps covering every rebuild of its tag.
  assert.deepEqual(await checkAges({ pins: [img], exceptions: advisory({ digest: undefined }), date: fresh, now }), []);
});

test("pins: a new third-party apt pin needs its owner-approved source record on the base branch", async () => {
  const date = async () => ({ published: day(30), via: "test" });
  const sh = (source: string) => scanFile("ops/setup.sh", `# apt-source: ${source}\napt-get install -y tool=1.2.3\n`);
  const third = sh("https://repo.example/apt noble main");
  const noRecord = await checkAges({ pins: third.pins, basePins: [], date, now });
  assert.equal(noRecord.length, 1);
  assert.match(noRecord[0] ?? "", /ecosystem: apt, package: tool, to: "https:\/\/repo\.example\/apt noble main", approved_by: owner/);
  const record = readExceptions('- { ecosystem: apt, package: tool, to: "https://repo.example/apt noble main", approved_by: owner, reference: "the owner said so" }');
  assert.deepEqual(await checkAges({ pins: third.pins, basePins: [], sourceExceptions: record, date, now }), []);
  // Another source or package, or a record not approved by the owner, covers nothing.
  for (const to of ["https://repo.example/apt stable main", "https://other.example/apt noble main"]) {
    assert.equal((await checkAges({ pins: third.pins, basePins: [], sourceExceptions: readExceptions(`- { ecosystem: apt, package: tool, to: "${to}", approved_by: owner }`), date, now })).length, 1);
  }
  assert.equal((await checkAges({ pins: third.pins, basePins: [], sourceExceptions: readExceptions('- { ecosystem: apt, package: tool, to: "https://repo.example/apt noble main", approved_by: maintainer }'), date, now })).length, 1);
  // The distro's own pockets need no record, and neither does a pin unchanged from the base.
  assert.deepEqual(await checkAges({ pins: sh("ubuntu noble").pins, basePins: [], date, now }), []);
  assert.deepEqual(await checkAges({ pins: sh("debian bookworm").pins, basePins: [], date, now }), []);
  assert.deepEqual(await checkAges({ pins: sh("https://security.ubuntu.com/ubuntu noble-security main").pins, basePins: [], date, now }), []);
  assert.deepEqual(await checkAges({ pins: sh("https://security.debian.org/debian-security bookworm-security main").pins, basePins: [], date, now }), []);
  assert.deepEqual(await checkAges({ pins: third.pins, basePins: third.pins, date, now }), []);
  // An identical pin elsewhere on the base is a different install: the new occurrence still needs the record.
  const moved = scanFile("ops/other.sh", `# apt-source: https://repo.example/apt noble main\napt-get install -y tool=1.2.3\n`);
  assert.equal((await checkAges({ pins: moved.pins, basePins: third.pins, date, now })).length, 1);
  // A second install of that pin in the same file is new too, however the base's line numbers have shifted.
  const twice = scanFile("ops/setup.sh", `# apt-source: https://repo.example/apt noble main\napt-get install -y tool=1.2.3\n# apt-source: https://repo.example/apt noble main\napt-get install -y tool=1.2.3\n`);
  assert.equal((await checkAges({ pins: twice.pins, basePins: third.pins, date, now })).length, 1);
  // Lines inserted above an unchanged pin move its `at` but not its source: it stays the base's own install.
  const shifted = scanFile("ops/setup.sh", `\n\n# apt-source: https://repo.example/apt noble main\napt-get install -y tool=1.2.3\n`);
  assert.deepEqual(await checkAges({ pins: shifted.pins, basePins: third.pins, date, now }), []);
  // A source URL that cannot be parsed is reported, never silently treated as the distro's own and left undated.
  const bad = sh("https://repo.example:bad/apt noble main");
  assert.match((await checkAges({ pins: bad.pins, basePins: [], date, now }))[0] ?? "", /not a valid repository URL/);
});

test("pins: best-version recommends a tag only at the digest its exception scopes", async () => {
  const { bestVersion } = await import("../.github/supply-chain/best-version.ts");
  const realFetch = globalThis.fetch;
  // Docker Hub serves one entry per tag: its current digest and push time.
  const hub = (tags: unknown[]) => (async (url: string) => {
    if (!String(url).includes("/tags")) throw new Error(`unexpected ${url}`);
    return new Response(JSON.stringify({ results: tags }), { status: 200 });
  }) as typeof fetch; // as: a stand-in that answers only the requests the picker makes
  const old = `sha256:${"a".repeat(64)}`, rebuilt = `sha256:${"b".repeat(64)}`;
  const exceptions = (over: Record<string, string | undefined>) => [{ ecosystem: "docker", package: "postgres", version: "17.12", advisory: "CVE-2026-1", ...over }];
  const older = { name: "17.11", digest: `sha256:${"c".repeat(64)}`, tag_last_pushed: day(30) };
  // The tag was rebuilt two days ago: the digest-scoped exception does not cover the rebuild, so 17.11 is picked.
  try {
    globalThis.fetch = hub([{ name: "17.12", digest: rebuilt, tag_last_pushed: day(2) }, older]);
    assert.equal((await bestVersion("docker", "postgres", { now, exceptions: exceptions({ digest: old }) })).version, "17.11");
    // The exception's own digest still wins: that tag at that digest is recommended, with the exception's note.
    globalThis.fetch = hub([{ name: "17.12", digest: old, tag_last_pushed: day(2) }, older]);
    const covered = await bestVersion("docker", "postgres", { now, exceptions: exceptions({ digest: old }) });
    assert.deepEqual([covered.version, covered.digest], ["17.12", old]);
    assert.match(covered.note ?? "", /CVE-2026-1/);
    // An exception with no digest keeps covering its version, as before.
    globalThis.fetch = hub([{ name: "17.12", digest: rebuilt, tag_last_pushed: day(2) }, older]);
    assert.equal((await bestVersion("docker", "postgres", { now, exceptions: exceptions({}) })).version, "17.12");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pins: an apt exception is recommended only from a source whose release serves it", async () => {
  const { gzipSync } = await import("node:zlib");
  const { bestVersion } = await import("../.github/supply-chain/best-version.ts");
  const realFetch = globalThis.fetch;
  // Two Debian releases serve `locales`: only trixie's -security pocket carries the exception's version.
  const published: Record<string, string> = { "2.41-12+deb13u6": day(2), "2.41-12+deb13u4": day(2), "2.41-12+deb13u3": day(30) };
  const entry = (version: string) => `Package: locales\nVersion: ${version}\nFilename: pool/main/g/glibc/locales_${version}_all.deb\n\n`;
  const indexes: Record<string, string[]> = {
    bookworm: ["2.41-12+deb13u4", "2.41-12+deb13u3"],
    "bookworm-security": ["2.41-12+deb13u4", "2.41-12+deb13u3"],
    trixie: ["2.41-12+deb13u4", "2.41-12+deb13u3"],
    "trixie-security": ["2.41-12+deb13u6", "2.41-12+deb13u4", "2.41-12+deb13u3"],
  };
  const exceptions = ["libc6", "libc-bin", "libc-l10n", "locales"].map((name) => ({ ecosystem: "apt", package: name, version: "2.41-12+deb13u6", advisory: "CVE-2026-84243" }));
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "HEAD") {
        const version = /locales_(.+)_all\.deb$/.exec(u)?.[1];
        if (!version || !(version in published)) throw new Error(`unexpected ${u}`);
        return new Response(null, { headers: { "last-modified": new Date(published[version]!).toUTCString() } });
      }
      const suite = /dists\/([a-z-]+)\//.exec(u)?.[1];
      if (!suite) throw new Error(`unexpected ${u}`);
      return new Response(gzipSync(Buffer.from((indexes[suite] ?? []).map(entry).join(""))), { status: 200 });
    }) as typeof fetch; // as: a stand-in that answers only the requests the picker makes
    // Trixie main does not carry the fix yet; its -security pocket does, so the exception stays the pick there.
    const trixie = await bestVersion("apt", "locales", { now, source: "https://deb.debian.org/debian trixie main", exceptions });
    assert.deepEqual([trixie.version, trixie.ageDays], ["2.41-12+deb13u6", 2]);
    assert.match(trixie.note!, /CVE-2026-84243/);
    // Bookworm's pockets never carry it: the picker keeps to bookworm's own newest 7-day-old version instead.
    const bookworm = await bestVersion("apt", "locales", { now, source: "https://deb.debian.org/debian bookworm main", exceptions });
    assert.deepEqual([bookworm.version, bookworm.ageDays], ["2.41-12+deb13u3", 30]);
    assert.equal(bookworm.note, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pins: an apt-gvisor exception still covers a version the gVisor listing no longer carries", async () => {
  const { gzipSync } = await import("node:zlib");
  const { bestVersion } = await import("../.github/supply-chain/best-version.ts");
  const realFetch = globalThis.fetch;
  const published: Record<string, string> = { "20251201.0": day(30) };
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("https://storage.googleapis.com/storage/v1/b/gvisor/o?")) return new Response(JSON.stringify({ prefixes: ["releases/dists/20260101/"] }), { status: 200 });
      if (init?.method === "HEAD") {
        const version = /runsc_(.+)_amd64\.deb$/.exec(u)?.[1];
        if (!version || !(version in published)) throw new Error(`unexpected ${u}`);
        return new Response(null, { headers: { "last-modified": new Date(published[version]!).toUTCString() } });
      }
      if (!/dists\/\d{8}\/main/.test(u)) throw new Error(`unexpected ${u}`);
      return new Response(gzipSync(Buffer.from("Package: runsc\nVersion: 20251201.0\nFilename: pool/main/r/runsc/runsc_20251201.0_amd64.deb\n\n")), { status: 200 });
    }) as typeof fetch; // as: a stand-in that answers only the requests the picker makes
    const exceptions = [{ ecosystem: "apt", package: "runsc", version: "20251215.0", advisory: "CVE-2026-1" }];
    const best = await bestVersion("apt-gvisor", "runsc", { now, exceptions });
    assert.deepEqual([best.version, best.ageDays], ["20251215.0", 0]);
    assert.match(best.note!, /CVE-2026-1/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pins: a broken security pocket fails the picker instead of silently dropping the exception", async () => {
  const { gzipSync } = await import("node:zlib");
  const { bestVersion } = await import("../.github/supply-chain/best-version.ts");
  const realFetch = globalThis.fetch;
  const published: Record<string, string> = { "2.41-12+deb13u3": day(30) };
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "HEAD") {
        const version = /locales_(.+)_all\.deb$/.exec(u)?.[1];
        if (!version || !(version in published)) throw new Error(`unexpected ${u}`);
        return new Response(null, { headers: { "last-modified": new Date(published[version]!).toUTCString() } });
      }
      // The -security index is corrupt in every form: neither .gz nor .xz decodes, and the plain index is absent.
      if (u.includes("/dists/forky-security/")) return new Response(u.endsWith(".gz") ? "not gzip" : u.endsWith(".xz") ? "not xz" : "missing", { status: u.endsWith(".gz") || u.endsWith(".xz") ? 200 : 404 });
      if (!u.includes("/dists/forky/main/")) throw new Error(`unexpected ${u}`);
      return new Response(gzipSync(Buffer.from("Package: locales\nVersion: 2.41-12+deb13u3\nFilename: pool/main/g/glibc/locales_2.41-12+deb13u3_all.deb\n\n")), { status: 200 });
    }) as typeof fetch; // as: a stand-in that answers only the requests the picker makes
    const exceptions = [{ ecosystem: "apt", package: "locales", version: "2.41-12+deb13u6", advisory: "CVE-2026-84243" }];
    await assert.rejects(bestVersion("apt", "locales", { now, source: "https://deb.debian.org/debian forky main", exceptions }));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pins: a third-party apt exception still covers a version its index does not list", async () => {
  const { gzipSync } = await import("node:zlib");
  const { bestVersion } = await import("../.github/supply-chain/best-version.ts");
  const realFetch = globalThis.fetch;
  const published: Record<string, string> = { "1.0.0": day(30) };
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "HEAD") {
        const version = /tool_(.+)_amd64\.deb$/.exec(u)?.[1];
        if (!version || !(version in published)) throw new Error(`unexpected ${u}`);
        return new Response(null, { headers: { "last-modified": new Date(published[version]!).toUTCString() } });
      }
      if (!u.endsWith("/dists/noble/stable/binary-amd64/Packages.gz")) throw new Error(`unexpected ${u}`);
      return new Response(gzipSync(Buffer.from("Package: tool\nVersion: 1.0.0\nFilename: pool/main/t/tool/tool_1.0.0_amd64.deb\n\n")), { status: 200 });
    }) as typeof fetch; // as: a stand-in that answers only the requests the picker makes
    const exceptions = [{ ecosystem: "apt", package: "tool", version: "2.0.0", advisory: "CVE-2026-2" }];
    const best = await bestVersion("apt", "tool", { now, source: "https://download.docker.com/linux/ubuntu noble stable", exceptions });
    assert.deepEqual([best.version, best.ageDays], ["2.0.0", 0]);
    assert.match(best.note!, /CVE-2026-2/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("pins: a security base URL still asks the main archive for -updates", async () => {
  const { gzipSync } = await import("node:zlib");
  const { bestVersion } = await import("../.github/supply-chain/best-version.ts");
  const realFetch = globalThis.fetch;
  const published: Record<string, string> = { "2.41-12+deb13u6": day(2), "2.41-12+deb13u3": day(30) };
  const entry = (v: string) => `Package: locales\nVersion: ${v}\nFilename: pool/main/g/glibc/locales_${v}_all.deb\n\n`;
  try {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "HEAD") {
        const version = /locales_(.+)_all\.deb$/.exec(u)?.[1];
        if (!version || !(version in published)) throw new Error(`unexpected ${u}`);
        return new Response(null, { headers: { "last-modified": new Date(published[version]!).toUTCString() } });
      }
      if (u.includes("deb.debian.org/debian/dists/sid-updates/")) return new Response(gzipSync(Buffer.from(entry("2.41-12+deb13u6"))), { status: 200 });
      if (u.includes("deb.debian.org/debian-security/dists/sid-security/")) return new Response(gzipSync(Buffer.from(entry("2.41-12+deb13u3"))), { status: 200 });
      return new Response("missing", { status: 404 });
    }) as typeof fetch; // as: a stand-in that answers only the requests the picker makes
    const exceptions = [{ ecosystem: "apt", package: "locales", version: "2.41-12+deb13u6", advisory: "CVE-2026-84243" }];
    const best = await bestVersion("apt", "locales", { now, source: "https://deb.debian.org/debian-security sid-security main", exceptions });
    assert.deepEqual([best.version, best.ageDays], ["2.41-12+deb13u6", 2]);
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
    writeFileSync(join(dir, "a é.sh"), "echo ééé 日本語\n");
    writeFileSync(join(dir, "b\nc.sh"), "echo newline in a name\n");
    mkdirSync(join(dir, "modules/primer"), { recursive: true });
    writeFileSync(join(dir, "modules/primer/module.yaml"), manifest("a"));
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "modules/primer/module.yaml"), manifest("b"));
    git("commit", "-qam", "re-pin");
    const head = git("rev-parse", "HEAD");
    // scanRef: every wanted path at the ref, read from the tree in one batch (the byte sizes of a file with multi-byte text, which sorts
    // before the manifest, must not shift the manifest's text).
    const ref = (r: string) => scanRef(r, dir).pins;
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

test("pins: apt sources are declared per Docker stage, distro pockets or a repository", async () => {
  const d = "@sha256:" + "f".repeat(64);
  const text = [
    `FROM debian:trixie-slim${d} AS tools`,
    "# apt-source: https://repo.example/apt trixie main",
    "RUN apt-get install -y tool=2.0 unpinned-tool",
    `FROM ubuntu:jammy${d}`,
    "# apt-source: ubuntu jammy",
    "RUN apt-get install -y jq=1.6.1-1 unpinned-ok",
    `FROM tools`,
    "RUN apt-get install -y more=1.0",
  ].join("\n");
  const r = scanFile("Dockerfile", text);
  const apt = r.pins.filter((p) => p.kind === "apt"), tool = apt[0]!, jq = apt[1]!;
  assert.deepEqual(tool.sources, ["https://repo.example/apt trixie main"]);
  assert.equal(jq.sources?.[0], "http://archive.ubuntu.com/ubuntu jammy-updates main");
  // Nothing carries over: the earlier stage's repository makes its own unpinned install a problem, and a stage that
  // extends it declares its own source.
  assert.equal(r.apt.length, 2);
  assert.match(r.apt[0] ?? "", /unpinned-tool/);
  assert.match(r.apt[1] ?? "", /Dockerfile:8: apt pin more=1\.0 declares no source/);
  // A repository written into sources.list.d is one too, declared or not: an unpinned install after it fails, one before it rides on the base, and removing one is not adding.
  const added = (order: string) => scanFile("Dockerfile", `RUN ${order}\n`).apt;
  assert.deepEqual(added("apt-get install -y curl && echo 'deb https://v.example/apt s main' > /etc/apt/sources.list.d/v.list"), []);
  assert.match(added("echo 'deb https://v.example/apt s main' > /etc/apt/sources.list.d/v.list && apt-get install -y tool")[0] ?? "", /apt install tool after an apt repository is declared or added/);
  assert.match(added("echo 'deb https://v.example/apt s main' > \"/etc/apt/sources.list.d/v.list\" && apt-get install -y tool")[0] ?? "", /apt install tool after/);
  assert.deepEqual(added("echo 'add-apt-repository later' && apt-get install -y tool"), []);
  assert.deepEqual(added("add-apt-repository --remove ppa:x/y && apt-get install -y tool"), []);
  // A repository written by an earlier RUN of the stage still makes a later unpinned install a problem.
  assert.match(scanFile("Dockerfile", "RUN echo 'deb https://v.example/apt s main' > /etc/apt/sources.list.d/v.list\nRUN apt-get install -y tool\n").apt[0] ?? "", /apt install tool after/);
  // A workflow's `run:` text is read across `\` continuations.
  const wf = scanFile(".github/workflows/a.yml", "    steps:\n      - run: |\n          # apt-source: ubuntu noble\n          sudo apt-get install -y \\\n            jq=1.6-2.1\n");
  assert.deepEqual([wf.apt, wf.pins.map((p) => p.name)], [[], ["jq"]]);
  // An indented `cat <<EOF` in a run block doesn't swallow the rest of the workflow; removing the repository ends the requirement.
  assert.equal(scanFile(".github/workflows/a.yml", "      - run: |\n          cat <<EOF > f\n          x\n          EOF\n          npm i -g a@1.0.0\n").pins.length, 1);
  assert.deepEqual(scanFile("Dockerfile", "RUN echo 'deb https://v.example/apt s main' > /etc/apt/sources.list.d/v.list\nRUN rm /etc/apt/sources.list.d/v.list\nRUN apt-get install -y tool\n").apt, []);
  // A 404 index is skipped, a 403 is an unreadable source and fails.
  const idx = (status: number) => async () => { throw Object.assign(new Error("x"), { noIndex: true, status }); };
  const two = { kind: "apt", name: "t", package: "t", version: "1", at: "x", sources: ["a", "b"] };
  await assert.rejects(dateApt(two, idx(403)));
  await assert.rejects(dateApt(two, idx(404)), /no declared apt source/);
  // A declaration inside a shell heredoc is read like any other.
  const heredoc = scanFile("Dockerfile", "RUN bash <<'EOF'\n# apt-source: debian bookworm\napt-get install -y tool=1.0\nEOF\n");
  assert.deepEqual([heredoc.apt, heredoc.pins.map((p) => p.name)], [[], ["tool"]]);
  // ...but a literal one in data a nested heredoc writes is not.
  assert.equal(scanFile("Dockerfile", "RUN bash <<'EOF'\ncat <<'X'\n# apt-source: debian bookworm\nX\napt-get install -y tool=1.0\nEOF\n").apt.length, 1);
  // The first declared source that lists the version dates it; a repository that doesn't list it is passed over.
  const tried: (string | undefined)[] = [];
  await dateApt({ ...tool, sources: ["https://a.example/apt s main", "https://b.example/apt s main"] }, async (_k, _n, opts) => {
    tried.push(opts?.source);
    if (opts?.source?.startsWith("https://a")) throw Object.assign(new Error("not listed"), { notListed: true });
    return { published: day(30), via: "test" };
  });
  assert.deepEqual(tried, ["https://a.example/apt s main", "https://b.example/apt s main"]);
});
