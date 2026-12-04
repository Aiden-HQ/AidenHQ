// The image-scan check (the product's CI and the app CI template). Its selection step, run for real on a scratch repo: a
// Dockerfile a PR changes is always selected, whatever its FROM (a `FROM $X` it can't resolve fails the scan; it is never
// skipped), a module.yaml-only service image re-pin selects that registry image, and a change that touches no image selects
// nothing. And its Dockerfile reader (modules/ci/template/.github/supply-chain/image-scan.ts), which names the only images grype pulls: it refuses
// anything but a plain digest-pinned reference.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { bases, ignored, main, meets, plan, readAccepted, readExceptions } from "../../modules/ci/template/.github/supply-chain/image-scan.ts";

const root = join(import.meta.dirname, "../..");
// The product's CI: its `find` step (.github/ci/find-images.sh) selects the service images a module.yaml-only change re-pins (an app
// repo's template has no modules/, so it is unchanged there). It runs in the scratch repository, from this checkout's script.
const findStep = () => `bash "${join(root, ".github/ci/find-images.sh")}"`;
// The app CI template's selection step (the same discovery bug bit it: a starter `Dockerfile.dockerignore` selected as a Dockerfile).
const templateFindStep = () => { const { jobs } = parse(readFileSync(join(root, "modules/ci/template/.github/workflows/ci.yml"), "utf8")); return jobs["image-changes"].steps.find((s: { id: string }) => s.id === "find").run; };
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

test("image-changes selects a module.yaml-only service image re-pin, and never an agent-level image line", (t) => {
  const { dir, git, put, env } = scratch(t);
  // The step reads services.run through the repository's own parser (modules/ci/template/.github/supply-chain/pins.ts), as CI runs it.
  put("modules/ci/template/.github/supply-chain/pins.ts", readFileSync(join(root, "modules/ci/template/.github/supply-chain/pins.ts"), "utf8"));
  put("modules/ci/template/.github/supply-chain/best-version.ts", readFileSync(join(root, "modules/ci/template/.github/supply-chain/best-version.ts"), "utf8"));
  // The step reads the computer images' named build contexts (scripts/computers.ts COMPUTER_CONTEXTS) from the checkout too.
  for (const f of ["computers.ts", "dir-hash.ts"]) put(`scripts/${f}`, readFileSync(join(root, `scripts/${f}`), "utf8"));
  put("services/computer/images/agent-base/Dockerfile", "FROM node:24\n");
  put("modules/apps-platform/starter/bun.lock", "a\n");
  const d = (c: string) => `@sha256:${c.repeat(64)}`;
  const manifest = (ref: string, agent = "agent-base") => `name: primer\nagents:\n  ui-designer:\n    image: ${agent}\nservices:\n  run:\n    primer-db:\n      image: ${ref}\n    primer-server:\n      build: ./server\n`;
  // A quoted service key (`"primer-db":`) is the same service to the compiler, so the selector must read it too.
  put("modules/primer/module.yaml", manifest(`postgres:17.12${d("a")}`).replace("    primer-db:", '    "primer-db":'));
  put("modules/design/module.yaml", manifest(`postgres:17.12${d("a")}`, "agent-base"));
  put("README.md", "x\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  // The step run for real on the scratch repo, as CI runs it: both outputs it writes.
  const select = () => {
    const head = git("rev-parse", "HEAD"), out = join(dir, "out");
    writeFileSync(out, "");
    execFileSync("bash", ["-c", findStep()], { cwd: dir, env: { ...env, BASE_SHA: base, PR_BASE: base, HEAD_SHA: head, GITHUB_OUTPUT: out, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }, stdio: "pipe" });
    return readFileSync(out, "utf8").trim();
  };
  // A docs-only change, and a change to the agent-level `image:` line alone, select nothing.
  put("README.md", "y\n");
  git("commit", "-qam", "docs");
  assert.equal(select(), "dockerfiles=\nservices=\ncontexts=");
  put("modules/design/module.yaml", manifest(`postgres:17.12${d("a")}`, "engineer"));
  git("commit", "-qam", "agent image");
  assert.equal(select(), "dockerfiles=\nservices=\ncontexts=");
  // A module.yaml-only re-pin of the service image selects that registry image (and no Dockerfile).
  put("modules/primer/module.yaml", manifest(`postgres:17.12${d("b")}`).replace("    primer-db:", '    "primer-db":'));
  git("commit", "-qam", "re-pin");
  assert.equal(select(), `dockerfiles=\nservices=postgres:17.12${d("b")}\ncontexts=`);
  // The forms the compiler reads as the same ref select too: a plain scalar continued on the next line, and a `build:` with
  // only a comment after it (YAML null, so the service still names an image).
  const multiline = `name: primer\nservices:\n  run:\n    primer-db:\n      build: # use the published image\n      image:\n        postgres:17.12${d("c")}\n`;
  put("modules/primer/module.yaml", multiline);
  git("commit", "-qam", "re-pin, multi-line");
  assert.equal(select(), `dockerfiles=\nservices=postgres:17.12${d("c")}\ncontexts=`);
  // A comment line between `image:` and its value is skipped by YAML too: the ref below it is still the service's image.
  put("modules/primer/module.yaml", `name: primer\nservices:\n  run:\n    primer-db:\n      image:\n        # the db\n        postgres:17.12${d("e")}\n`);
  git("commit", "-qam", "re-pin, comment line");
  assert.equal(select(), `dockerfiles=\nservices=postgres:17.12${d("e")}\ncontexts=`);
  // A bare `build:` with a real value is this repository's own image: it selects nothing.
  put("modules/primer/module.yaml", `name: primer\nservices:\n  run:\n    primer-db:\n      build: ./server\n      image: postgres:17.12${d("d")}\n`);
  git("commit", "-qam", "built");
  assert.equal(select(), "dockerfiles=\nservices=\ncontexts=");
  // A change limited to a named context root's lock file (the starter's bun.lock) selects the image that copies that context.
  put("modules/apps-platform/starter/bun.lock", "b\n");
  git("commit", "-qam", "context lockfile");
  // The named contexts travel as one `--context <Dockerfile>:<name>=<dir>` argv word each, from the same mapping selection used.
  assert.equal(select(), "dockerfiles=services/computer/images/agent-base/Dockerfile\nservices=\ncontexts=services/computer/images/agent-base/Dockerfile:design-system=modules/apps-platform/design-system services/computer/images/agent-base/Dockerfile:app-starter=modules/apps-platform/starter services/computer/images/agent-base/Dockerfile:design-eval=modules/design/eval");
});

test("a changed engineer or session computer Dockerfile emits its base chain's named contexts", (t) => {
  const { dir, git, put, env } = scratch(t);
  for (const f of ["pins.ts", "best-version.ts"]) put(`modules/ci/template/.github/supply-chain/${f}`, readFileSync(join(root, `modules/ci/template/.github/supply-chain/${f}`), "utf8"));
  for (const f of ["computers.ts", "dir-hash.ts"]) put(`scripts/${f}`, readFileSync(join(root, `scripts/${f}`), "utf8"));
  // The chain as it is built: session FROM engineer, engineer FROM agent-base; agent-base carries the starter from a named context.
  const img = (name: string) => `services/computer/images/${name}/Dockerfile`;
  put(img("browser"), `FROM debian:trixie@sha256:${"a".repeat(64)}\n`);
  put(img("agent-base"), "FROM aidenhq/computer-browser\nCOPY --from=app-starter /app /app\n");
  put(img("engineer"), "FROM aidenhq/computer-agent-base\nCOPY --from=code-review-recipe . /r\n");
  put(img("session"), "FROM aidenhq/computer-engineer\n");
  for (const [name, d] of Object.entries({ "design-system": "modules/apps-platform/design-system", "app-starter": "modules/apps-platform/starter", "design-eval": "modules/design/eval", "code-review-recipe": "modules/code-review/recipe" })) {
    put(`${d}/package.json`, `{"name":"${name}"}\n`);
    put(`${d}/.dockerignore`, "node_modules\n");
  }
  put("README.md", "x\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const select = () => {
    const head = git("rev-parse", "HEAD"), out = join(dir, "out");
    writeFileSync(out, "");
    execFileSync("bash", ["-c", findStep()], { cwd: dir, env: { ...env, BASE_SHA: base, PR_BASE: base, HEAD_SHA: head, GITHUB_OUTPUT: out, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" }, stdio: "pipe" });
    const lines = readFileSync(out, "utf8").trim().split("\n");
    const contexts = (lines.find((l) => l.startsWith("contexts=")) ?? "").slice("contexts=".length).split(" ").filter(Boolean).sort();
    return { dockerfiles: (lines.find((l) => l.startsWith("dockerfiles=")) ?? "").slice("dockerfiles=".length), contexts };
  };
  // Each image emits its own contexts and its FROM chain's: engineer adds the recipe, which session inherits from it.
  const recipe = img("engineer") + ":code-review-recipe=modules/code-review/recipe";
  const agentBase = [img("agent-base") + ":app-starter=modules/apps-platform/starter", img("agent-base") + ":design-eval=modules/design/eval", img("agent-base") + ":design-system=modules/apps-platform/design-system"].sort();
  for (const name of ["agent-base", "engineer", "session"]) {
    put(img(name), readFileSync(join(dir, img(name)), "utf8") + `# change ${name}\n`);
    git("commit", "-qam", `change ${name}`);
    assert.deepEqual(select(), { dockerfiles: img(name), contexts: (name === "agent-base" ? [...agentBase] : [...agentBase, recipe]).sort() }, `a changed ${name} Dockerfile carries its chain's contexts`);
  }
  // A Dockerfile outside the computer images' chain emits none.
  put("services/other/Dockerfile", `FROM debian:trixie@sha256:${"a".repeat(64)}\n`);
  git("add", "-A");
  git("commit", "-qm", "other");
  assert.deepEqual(select(), { dockerfiles: "services/other/Dockerfile", contexts: [] });
  // A change to the context mapping itself (scripts/computers.ts) selects every computer image: it can repoint a context with no file under a root changing.
  put("scripts/computers.ts", readFileSync(join(dir, "scripts/computers.ts"), "utf8") + "// remap\n");
  git("commit", "-qam", "remap");
  assert.deepEqual(select().dockerfiles.split(" ").sort(), ["agent-base", "browser", "engineer", "session"].map(img).sort());
  // And the scan resolves the chain with exactly those contexts, as CI passes them: the base's COPY --from=app-starter finds it.
  const contexts = new Map([["services/computer/images/agent-base/Dockerfile", new Map(Object.entries({ "design-system": "modules/apps-platform/design-system", "app-starter": "modules/apps-platform/starter", "design-eval": "modules/design/eval" }))], [img("engineer"), new Map([["code-review-recipe", "modules/code-review/recipe"]])]]);
  const local = new Map(Object.entries({ "aidenhq/computer-browser": img("browser"), "aidenhq/computer-agent-base": img("agent-base"), "aidenhq/computer-engineer": img("engineer"), "aidenhq/computer-session": img("session") }));
  for (const name of ["engineer", "session"]) {
    const { dirs, notes } = plan([img(name)], { root: dir, local, contexts });
    // The chain resolves to every Dockerfile it visits and to each agent-base context; the starter is where the base copies from.
    const chain = name === "session" ? ["session", "engineer", "agent-base"] : ["engineer", "agent-base"];
    assert.deepEqual([...dirs].sort(), ["modules/apps-platform/design-system", "modules/apps-platform/starter", "modules/design/eval", ...(name === "session" || name === "engineer" ? ["modules/code-review/recipe"] : []), dirname(img("browser")), ...chain.map((i) => dirname(img(i)))].sort());
    assert.ok(notes.some((n) => n.includes(img("agent-base"))), "the chain reaches agent-base");
  }
});

test("neither selection step passes a Dockerfile-specific ignore file to the scanner as a Dockerfile", (t) => {
  const { dir, git, put, env } = scratch(t);
  // The starter ships `Dockerfile.dockerignore` beside its `Dockerfile`: a Dockerfile-specific ignore file. The discovery glob
  // matches it as a Dockerfile (`[Dd]ockerfile*`), and the scanner aborts on it with `no FROM line`. A change to the ignore file
  // itself, or to the starter's root `.dockerignore` (its named build context's filter), must still scan the Dockerfile.
  for (const f of ["pins.ts", "best-version.ts"]) put(`modules/ci/template/.github/supply-chain/${f}`, readFileSync(join(root, `modules/ci/template/.github/supply-chain/${f}`), "utf8"));
  for (const f of ["computers.ts", "dir-hash.ts"]) put(`scripts/${f}`, readFileSync(join(root, `scripts/${f}`), "utf8"));
  const starters = "modules/apps-platform/starter";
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
  assert.deepEqual(ignored(both.images[0]!, [{ image: "postgres", path: "/var/lib/dpkg/status", when: "RUN true", reason: "a Dockerfile fix" }]).ignore, []);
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
  for (const [bad, why] of [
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
  ]) assert.throws(() => bases(bad), why, bad);
});

test("a Dockerfile's apk upgrade step satisfies its RUN exception only as plain words, never with shell syntax", () => {
  const d = "@sha256:" + "b".repeat(64);
  const ex = readExceptions('- { image: caddy, path: /lib/apk/db/installed, when: "RUN apk upgrade", reason: "the build upgrades every package" }');
  const satisfies = (run: string) => bases(`FROM caddy:2.11.9${d}\nUSER root\n${run}\nUSER 1000:100\n`).uses.some((u) => meets(ex[0]!, u));
  assert.equal(satisfies("RUN apk upgrade --no-cache"), true);
  // A step that goes on after the upgrade (`&&`, `;`, a loop) is kept whole, so the exception does not hold for it.
  assert.equal(satisfies("RUN apk upgrade --no-cache && echo done"), true);
  assert.equal(satisfies('RUN apk upgrade --no-cache && for p in zlib; do v="$(apk info -v "$p")"; done'), false);
  // The front door's own Dockerfile must hold its exception: the scan reads the base's package database.
  const df = readFileSync(join(root, "services/caddy/Dockerfile"), "utf8");
  const caddy = readExceptions(readFileSync(join(root, ".github/image-scan-exceptions.yaml"), "utf8")).filter((e) => e.image === "caddy");
  assert.equal(caddy.length, 1);
  assert.ok(bases(df).uses.some((u) => meets(caddy[0]!, u)), "services/caddy/Dockerfile satisfies the caddy RUN apk upgrade exception");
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
  // The repository's own cadvisor Dockerfile satisfies it: only libpfm's three files and the binaries leave upstream.
  const cadvisor = readExceptions(readFileSync(join(root, ".github/image-scan-exceptions.yaml"), "utf8")).filter((e) => e.image === "ghcr.io/google/cadvisor");
  assert.equal(cadvisor.length, 1);
  assert.ok(bases(readFileSync(join(root, "modules/monitoring/cadvisor/Dockerfile"), "utf8")).uses.some((u) => meets(cadvisor[0]!, u)),
    "modules/monitoring/cadvisor/Dockerfile satisfies the cadvisor build-stage exception");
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
