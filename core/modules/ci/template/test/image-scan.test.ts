// The image-scan check (the product's CI and the app CI template). Its selection step, run for real on a scratch repo: a
// Dockerfile a PR changes is always selected, whatever its FROM (a `FROM $X` it can't resolve fails the scan; it is never
// skipped), and a change that touches no image selects nothing. And its Dockerfile reader (core/modules/ci/template/.github/supply-chain/image-scan.ts), which names the only images grype pulls: it refuses
// anything but a plain digest-pinned reference.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bases, ignored, main, meets, plan, readAccepted, readExceptions } from "../.github/supply-chain/image-scan.ts";

declare const Bun: { YAML: { parse(text: string): any } }; // the tests run under Bun; the scripts typecheck sees Node types only
const root = join(import.meta.dirname, "../../../../..");
// The product's CI: its `find` step (.github/ci/find-images.sh), run in the scratch repository from this checkout's script.
const findStep = () => `bash "${join(root, ".github/ci/find-images.sh")}"`;
// The app CI template's selection step (the same discovery bug bit it: a starter `Dockerfile.dockerignore` selected as a Dockerfile).
const templateFindStep = () => { const { jobs } = Bun.YAML.parse(readFileSync(join(root, "core/modules/ci/template/.github/workflows/ci.yml"), "utf8")); return jobs["image-changes"].steps.find((s: { id: string }) => s.id === "find").run; };
// A scratch repository of its own, with a git and a put bound to it.
const scratch = (t: { after: (f: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), "image-scan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, env, stdio: "pipe" }).toString().trim();
  const put = (p: string, text: string) => (mkdirSync(join(dir, dirname(p)), { recursive: true }), writeFileSync(join(dir, p), text));
  git("init", "-q", "-b", "main");
  return { dir, git, put, env };
};

test("image-changes selects a Dockerfile whose own folder changes a Dockerfile or dependency file, and nothing for other changes", (t) => {
  const { dir, git, put, env } = scratch(t);
  put("core/image/Dockerfile", `FROM debian:trixie@sha256:${"a".repeat(64)}\n`);
  put("core/image/package.json", "{}\n");
  put("README.md", "x\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const select = () => {
    const head = git("rev-parse", "HEAD"), out = join(dir, "out");
    writeFileSync(out, "");
    execFileSync("bash", ["-c", findStep()], { cwd: dir, env: { ...env, BASE_SHA: base, PR_BASE: base, HEAD_SHA: head, GITHUB_OUTPUT: out, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }, stdio: "pipe" });
    return readFileSync(out, "utf8").trim();
  };
  put("README.md", "y\n");
  git("commit", "-qam", "docs");
  assert.equal(select(), "dockerfiles=");
  put("core/image/package.json", '{"a":1}\n');
  git("commit", "-qam", "dependency");
  assert.equal(select(), "dockerfiles=core/image/Dockerfile");
});

test("a schedule run's whole-repo change list reaches the selection step, past the environment limit", (t) => {
  const { dir, git, put, env } = scratch(t);
  // A schedule run has no diff base, so every path is changed: a few thousand of them is past one environment string's
  // limit (131072 bytes), which is what used to kill the step before it selected anything.
  put("README.md", "x\n");
  for (let i = 0; i < 6_000; i++) put(`bulk/${String(i).padStart(6, "0")}-${"a".repeat(20)}.txt`, "x\n");
  git("add", "-A");
  git("commit", "-qm", "whole repo");
  const head = git("rev-parse", "HEAD"), out = join(dir, "out");
  writeFileSync(out, "");
  // GITHUB_REF=refs/heads/main with PUSH_BEFORE unset: base.sh prints nothing, so the empty tree is the base.
  const runEnv: Record<string, string | undefined> = { ...env, HEAD_SHA: head, GITHUB_OUTPUT: out, GITHUB_REF: "refs/heads/main" };
  delete runEnv.PUSH_BEFORE;
  execFileSync("bash", ["-c", findStep()], { cwd: dir, env: runEnv, stdio: "pipe" });
  assert.deepEqual(readFileSync(out, "utf8").trim().split("\n"), ["dockerfiles="]);
});

test("neither selection step passes a Dockerfile-specific ignore file to the scanner as a Dockerfile", (t) => {
  const { dir, git, put, env } = scratch(t);
  // The starter ships `Dockerfile.dockerignore` beside its `Dockerfile`: a Dockerfile-specific ignore file. The discovery glob
  // matches it as a Dockerfile (`[Dd]ockerfile*`), and the scanner aborts on it with `no FROM line`. A change to the ignore file
  // itself, or to the starter's root `.dockerignore` (its named build context's filter), must still scan the Dockerfile.
  const starters = "core/modules/apps-platform/starter";
  put(`${starters}/Dockerfile`, "FROM node:24\n");
  put(`${starters}/Dockerfile.dockerignore`, "node_modules\n");
  put(`${starters}/.dockerignore`, "node_modules\n");
  put("README.md", "x\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const select = (step: () => string) => {
    const head = git("rev-parse", "HEAD"), out = join(dir, "out");
    writeFileSync(out, "");
    execFileSync("bash", ["-c", step()], { cwd: dir, env: { ...env, BASE_SHA: base, PR_BASE: base, HEAD_SHA: head, GITHUB_OUTPUT: out, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }, stdio: "pipe" });
    return readFileSync(out, "utf8").trim().split("\n")[0];
  };
  // A change to the starter's root `.dockerignore` (its named context's filter) scans its Dockerfile, once: never the ignore
  // files themselves, which the discovery glob would otherwise pass to the scanner (`Dockerfile.dockerignore`).
  put(`${starters}/.dockerignore`, "node_modules\ndist\n");
  git("commit", "-qam", "ignore file");
  for (const step of [findStep, templateFindStep]) assert.equal(select(step), `dockerfiles=${starters}/Dockerfile`);
  // So does a change to the Dockerfile-specific ignore file beside it.
  put(`${starters}/Dockerfile.dockerignore`, "node_modules\ndist\n");
  git("commit", "-qam", "specific ignore file");
  for (const step of [findStep, templateFindStep]) assert.equal(select(step), `dockerfiles=${starters}/Dockerfile`);
  // A dependency bump in the same folder selects it too.
  put(`${starters}/bun.lock`, "{}\n");
  git("add", "-A");
  git("commit", "-qm", "bump");
  for (const step of [findStep, templateFindStep]) assert.equal(select(step), `dockerfiles=${starters}/Dockerfile`);
});

test("plan scans a selected service image from the registry, never as a build", (t) => {
  const d = "@sha256:" + "a".repeat(64);
  const ref = `postgres:17.12${d}`;
  // A service image with no Dockerfile is a registry target, whole: no per-path Dockerfile exception can hold for it.
  const p = plan([], { root, services: [ref] });
  assert.deepEqual(p.dirs, []);
  assert.deepEqual(p.images, [{ ref, uses: [], service: true }]);
  // A Dockerfile that also names the image keeps its uses, but the image stays a service target: its direct use is kept so a
  // Dockerfile-only path exception can never hide a finding in the registry image the service actually runs.
  const { dir, put } = scratch(t);
  put("db/Dockerfile", `FROM ${ref}\n`);
  const both = plan(["db/Dockerfile"], { root: dir, services: [ref] });
  assert.deepEqual(both.images, [{ ref, uses: [{ final: true, finalRuns: [], copies: [], mounted: false, df: "db/Dockerfile" }], service: true }]);
  // And such an image ignores no path: its registry copy ships as published, whatever a Dockerfile does to its own.
  assert.deepEqual(ignored(both.images[0]!, [{ image: "postgres", path: "/var/lib/dpkg/status", when: "RUN true" }]).ignore, []);
});

test("the image-scan reader passes grype digest-pinned references only, and refuses injected or odd ones", () => {
  const d = "@sha256:" + "a".repeat(64);
  const node = `node:24.22.2-bookworm-slim${d}`;
  const text = [
    `# syntax=docker/dockerfile:1${d}`,
    `ARG BASE=${node}`,
    "# a comment inside the continuation",
    "FROM --platform=$BUILDPLATFORM \\",
    "  ${BASE} AS build",
    "RUN npm install -g npm@11.21.2",
    `from ghcr.io/acme/tool:1.2${d} AS tool`,
    "COPY --from=build /a /a",
    "COPY --from=0 /b /b",
    `COPY --from=docker.io/library/busybox:1${d} /bin/sh /sh`,
    "FROM build AS final",
  ].join("\r\n");
  // The final image is built on node (through the `build` alias); the other two only have files copied out of them.
  assert.deepEqual(bases(text).refs, [{ image: node, final: true }, { image: `ghcr.io/acme/tool:1.2${d}`, final: false }, { image: `docker.io/library/busybox:1${d}`, final: false }]);
  assert.deepEqual(bases("ARG BASE=acme/base\nFROM ${BASE}\n", new Set(["acme/base"])).refs, [{ local: "acme/base", final: true }]);
  // A named build context is files, not an image: only COPY --from may name one, and only when declared --context.
  assert.deepEqual(bases(`FROM ${node}\nCOPY --from=starter /app /app\n`, new Set(), new Set(["starter"])).refs, [{ image: node, final: true }]);
  assert.throws(() => bases(`FROM ${node}\nCOPY --from=starter /app /app\n`), /pinned by digest/);
  assert.throws(() => bases("FROM starter\n", new Set(), new Set(["starter"])), /pinned by digest/);
  assert.deepEqual(bases(`FROM ${node}\nRUN --mount=type=bind,FROM=ghcr.io/acme/x:1${d},target=/x true\n`).refs.map((r) => r.image), [node, `ghcr.io/acme/x:1${d}`]);
  const refused: [string, RegExp][] = [
    ["FROM node:24\n", /pinned by digest/], // a tag alone
    ["FROM acme/base\n", /pinned by digest/], // a name not declared --local is never pulled from a registry
    ["ARG BASE\nFROM $BASE\n", /no default/],
    [`FROM node${d}\nARG BASE=x\nFROM $BASE\n`, /no default/], // an ARG after the first FROM is a stage's, not global
    [`ARG B=node${d}\nFROM \${B:-evil}\n`, /plain ARG reference/],
    [`ARG B="node${d}"\nFROM $B\n`, /plain, unquoted/],
    [`ARG B=$(id)\nFROM node${d}\n`, /plain, unquoted/],
    [`FROM node${d};id\n`, /pinned by digest/],
    [`FROM node${d} AS x y\n`, /FROM <image>/],
    [`FROM --network=host node${d}\n`, /only --platform/],
    [`FROM -c${d}\n`, /only --platform/],
    [`FROM Node${d}\n`, /pinned by digest/],
    [`FROM node${d}\nCOPY --from=$X /a /a\n`, /variable/],
    [`FROM node${d}\nCOPY --from=evil:latest /a /a\n`, /pinned by digest/],
    // Directives BuildKit reads: indented, after a shebang, `//` style. Another escape or frontend changes the whole file.
    [`  # escape=\`\nFROM node${d}\n`, /no escape directive/],
    [`# syntax=acme/frontend:1${d}\nFROM node${d}\n`, /only docker\/dockerfile/],
    [`#!/bin/sh\n# syntax=acme/frontend:1${d}\nFROM scratch\n`, /only docker\/dockerfile/],
    [`// syntax=acme/frontend:1${d}\nFROM scratch\n`, /only docker\/dockerfile/],
    [`FROM --platform=linux/arm64 node${d}\n`, /only --platform=linux\/amd64/],
    // A heredoc's body could hide a stage name (`FROM scratch AS alpine`) that makes a real `FROM alpine` look local.
    [`FROM scratch\nCOPY <<EOF /data\nFROM scratch AS alpine\nEOF\nFROM alpine\n`, /heredoc/],
    [`FROM node${d}\nRUN --mount=type=bind,from=evil:1,target=/x true\n`, /pinned by digest/],
    [`FROM scratch\nRUN --mount=type=bind,FROM=evil:latest,target=/x true\n`, /pinned by digest/], // keys are case-insensitive
    [`FROM scratch\nRUN --mount=type=bind,"from=evil:latest",target=/x true\n`, /quoted/],
    [`FROM node${d}\nONBUILD COPY --from=evil:1 / /\n`, /ONBUILD/],
    ["FROM 0\n", /pinned by digest/], // FROM never takes a stage index: an image named 0
    ["RUN id\n", /before the first FROM/],
  ];
  for (const [bad, why] of refused) assert.throws(() => bases(bad), why, bad);
});

test("a Dockerfile's apk upgrade step satisfies its RUN exception only as plain words, never with shell syntax", () => {
  const d = "@sha256:" + "b".repeat(64);
  const ex = readExceptions('- { image: caddy, path: /lib/apk/db/installed, when: "RUN apk upgrade", reason: "the build upgrades every package" }');
  const satisfies = (run: string) => bases(`FROM caddy:2.11.9${d}\nUSER root\n${run}\nUSER 1000:100\n`).uses.some((u) => meets(ex[0]!, u));
  assert.equal(satisfies("RUN apk upgrade --no-cache"), true);
  // A step that goes on after the upgrade (`&&`, `;`, a loop) is kept whole, so the exception does not hold for it.
  assert.equal(satisfies("RUN apk upgrade --no-cache && echo done"), true);
  assert.equal(satisfies('RUN apk upgrade --no-cache && for p in zlib; do v="$(apk info -v "$p")"; done'), false);
});

test("a build-stage exception holds only while every COPY out of the stage names a path that can't carry it", () => {
  const d = "@sha256:" + "c".repeat(64);
  const ex = readExceptions('- { image: ghcr.io/google/cadvisor, path: /lib/apk/db/installed, when: build-stage, reason: "its Alpine packages never ship" }');
  const holds = (copy: string) => {
    const df = `FROM ghcr.io/google/cadvisor:v0.61.1${d} AS upstream\nFROM alpine:3.24.4${d}\n${copy}\n`;
    return meets(ex[0]!, bases(df).uses[0]!);
  };
  assert.equal(holds("COPY --from=upstream /usr/local/lib/libpfm.so.4.10.1 /usr/local/lib/libpfm.so.4.10.1"), true);
  assert.equal(holds("COPY --from=upstream /usr/local/lib /usr/local/lib"), true); // a directory that can't hold it is fine
  // A glob anywhere, or a directory that holds the path, out of the stage could carry the package DB: assumed to.
  assert.equal(holds("COPY --from=upstream /usr/local/lib/libpfm.so* /usr/local/lib/"), false);
  assert.equal(holds("COPY --from=upstream /lib /lib"), false);
  assert.equal(holds("COPY --from=upstream /lib/apk/db/installed /lib/apk/db/installed"), false);
});

test("an accepted risk's 14-day cap is whole calendar days: 14 days out passes, 15 throws", () => {
  const d = "@sha256:" + "a".repeat(64);
  const entry = (date: string) => `- { id: CVE-2026-1234, image: postgres${d}, expires: ${date}, reason: "no release fixes it yet" }\n`;
  // Renewed 2026-11-29 12:00 UTC: 2026-12-13 is exactly 14 calendar days out and passes (the +1 day of "in force through
  // the end of its date" must not push it over); 2026-12-14 is 15 days out and throws.
  const renewed = Date.parse("2026-11-29T12:00:00Z");
  assert.equal(readAccepted(entry("2026-12-13"), renewed).entries.length, 1);
  assert.throws(() => readAccepted(entry("2026-12-14"), renewed), /expires at most 14 days ahead/);
  // The boundary is the calendar date at UTC midnight, not the time of day: any instant on 2026-11-29 caps at 2026-12-13.
  assert.equal(readAccepted(entry("2026-12-13"), Date.parse("2026-11-29T00:00:00Z")).entries.length, 1);
  assert.equal(readAccepted(entry("2026-12-13"), Date.parse("2026-11-29T23:59:59Z")).entries.length, 1);
  // An entry stays in force through the end of its expiry date, then expires.
  assert.equal(readAccepted(entry("2026-12-13"), Date.parse("2026-12-13T23:59:59Z")).entries.length, 1);
  assert.equal(readAccepted(entry("2026-12-13"), Date.parse("2026-12-14T00:00:00Z")).expired.length, 1);
});

test("an undated accepted risk or vulnerability exception holds until a PR removes it; a dated one still expires", () => {
  const d = "@sha256:" + "a".repeat(64);
  const far = Date.parse("2030-01-01T00:00:00Z");
  const undated = `- { id: CVE-2026-1234, image: postgres${d}, reason: "no release fixes it yet" }\n`;
  assert.equal(readAccepted(undated, far).entries.length, 1);
  assert.equal(readAccepted(undated, far).expired.length, 0);
  assert.equal(readAccepted(`- { id: CVE-2026-1234, image: postgres${d}, expires: 2026-12-13, reason: "no release fixes it yet" }\n`, far).expired.length, 1);
  const ex = readExceptions(`- { image: docker, vulnerability: GO-2026-6612, reason: "no fixed docker CLI yet" }\n`, far);
  assert.deepEqual(ignored({ ref: "docker:29@sha256:" + "b".repeat(64), uses: [] }, ex, far).vulnerabilities, ["GO-2026-6612"]);
  const dated = readExceptions(`- { image: docker, vulnerability: GO-2026-6612, expires: 2026-12-13, reason: "no fixed docker CLI yet" }\n`, Date.parse("2026-12-01T00:00:00Z"));
  assert.deepEqual(ignored({ ref: "docker:29@sha256:" + "b".repeat(64), uses: [] }, dated, far).vulnerabilities, []);
});

// image-scan's exit code as CI sees it. grype exit 2 is a completed scan with findings, any other non-zero (or a spawn
// failure, no grype on PATH) is a scan that did not run. --advisory lets findings through; a cannot-run failure and a
// malformed accepted or exceptions file are non-zero in both modes. Runs `main()` for real in a scratch checkout with a
// stub grype.
const runScan = (t: { after: (f: () => void) => void }, { grype, accepted, exceptions }: { grype: number | "missing"; accepted?: string; exceptions?: string }) => {
  const { dir, put } = scratch(t);
  put("Dockerfile", `FROM postgres:17.12@sha256:${"a".repeat(64)}\n`);
  const args: string[] = [];
  if (accepted !== undefined) (put("accepted.yaml", accepted), args.push("--accepted", "accepted.yaml"));
  if (exceptions !== undefined) (put("exceptions.yaml", exceptions), args.push("--exceptions", "exceptions.yaml"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  if (grype !== "missing") {
    writeFileSync(join(bin, "grype"), `#!/bin/sh\n[ "$1" = version ] && exit 0\nexit ${grype}\n`);
    chmodSync(join(bin, "grype"), 0o755);
  }
  return (advisory: boolean) => {
    const cwd = process.cwd(), path = process.env.PATH, log = console.log;
    console.log = () => {};
    process.chdir(dir);
    // The missing case gets the scratch bin alone: the CI runner image installs grype at /usr/local/bin (modules/ci/runner),
    // so a prefix would leave the real binary on PATH and run a real scan (network) instead of testing its absence.
    process.env.PATH = grype === "missing" ? bin : `${bin}:${path ?? ""}`;
    try { return main([...(advisory ? ["--advisory"] : []), ...args, "--", "Dockerfile"]); }
    finally { process.chdir(cwd); process.env.PATH = path; console.log = log; }
  };
};

test("main: grype exit 2 is findings (advisory green, default red), any other non-zero is a scan that did not run", (t) => {
  const d = "@sha256:" + "a".repeat(64);
  const entry = `accepted:\n  - { id: CVE-2026-1234, image: postgres:17.12${d}, expires: ${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}, reason: "no release fixes it yet" }\n`;
  // A completed scan with findings: --advisory (the product's CI) is 0, the default (app repos) fails.
  const findings = runScan(t, { grype: 2, accepted: entry });
  assert.equal(findings(true), 0);
  assert.equal(findings(false), 1);
  // A scan that did not run (grype's exit 1: database, pull or setup) is red in both modes.
  const error = runScan(t, { grype: 1, accepted: entry });
  assert.equal(error(true), 1);
  assert.equal(error(false), 1);
  // A spawn failure, grype not on PATH, is red in both modes too.
  const missing = runScan(t, { grype: "missing", accepted: entry });
  assert.equal(missing(true), 1);
  assert.equal(missing(false), 1);
  // A malformed accepted file is a cannot-run failure in both modes, whatever grype would have done.
  const bad = runScan(t, { grype: 0, accepted: "accepted:\n  - this is not an entry\n" });
  assert.equal(bad(true), 1);
  assert.equal(bad(false), 1);
  // So is a malformed exceptions file.
  const badExceptions = runScan(t, { grype: 0, exceptions: "exceptions:\n  - { image: postgres }\n" });
  assert.equal(badExceptions(true), 1);
  assert.equal(badExceptions(false), 1);
  // An expired accepted risk is a finding (it stops suppressing its CVE), not a scan that couldn't run: advisory green, default red.
  const expired = runScan(t, { grype: 0, accepted: `accepted:\n  - { id: CVE-2026-1234, image: postgres:17.12${d}, expires: 2020-01-01, reason: "no release fixed it then" }\n` });
  assert.equal(expired(true), 0);
  assert.equal(expired(false), 1);
  // And a clean completed scan is green either way.
  const clean = runScan(t, { grype: 0 });
  assert.equal(clean(true), 0);
  assert.equal(clean(false), 0);
});
