// The box's `gh` wrapper (images/agent-base/gh): which repo it asks a token for, that an `aidenhq clone`'s aidenhq:// origin
// reaches gh as GH_REPO, that a refused token stops the call with the helper's reason, and that a call naming no repo runs
// without one. The credential helper and the real gh are stubs; git is the host's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function box(refuse = false) {
  const dir = mkdtempSync(join(tmpdir(), "tb-gh-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  copyFileSync(join(here, "../images/agent-base/gh"), join(bin, "gh"));
  // The helper answers a token naming the repo it was asked for, or refuses as the kernel does when GitHub isn't connected.
  writeFileSync(join(bin, "git-credential-aidenhq"), refuse
    ? "#!/bin/sh\ncat >/dev/null; echo 'git-credential-aidenhq: no token for x (409): set up the GitHub App' >&2; exit 1\n"
    : "#!/bin/sh\np=$(sed -n 's/^path=//p'); printf 'username=x-access-token\\npassword=tok:%s\\n' \"$p\"\n");
  writeFileSync(join(bin, "real-gh"), '#!/bin/sh\necho "token=${GH_TOKEN:-} repo=${GH_REPO:-} prompt=${GH_PROMPT_DISABLED:-} args=$*"\n');
  for (const f of ["gh", "git-credential-aidenhq", "real-gh"]) chmodSync(join(bin, f), 0o755);
  const clone = join(dir, "widgets");
  mkdirSync(clone);
  spawnSync("git", ["init", "-q"], { cwd: clone });
  spawnSync("git", ["remote", "add", "origin", "aidenhq://acme/widgets"], { cwd: clone });
  const run = (args: string[], cwd = clone) => {
    const env: Record<string, string> = { PATH: `${bin}:${process.env.PATH}`, AIDENHQ_REAL_GH: join(bin, "real-gh"), HOME: dir };
    const r = spawnSync(join(bin, "gh"), args, { cwd, env, encoding: "utf8" });
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
  };
  return { run, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("an aidenhq clone's origin names the repo: its token, and GH_REPO for gh", () => {
  const b = box();
  try {
    assert.equal(b.run(["pr", "view", "7", "--comments"]).out, "token=tok:acme/widgets repo=acme/widgets prompt=1 args=pr view 7 --comments");
    // -R, a URL and an api path each name their own repo, ahead of the origin (which then isn't passed as GH_REPO).
    assert.equal(b.run(["-R", "acme/other", "pr", "view", "1"]).out, "token=tok:acme/other repo= prompt=1 args=-R acme/other pr view 1");
    assert.match(b.run(["pr", "view", "https://github.com/acme/site/pull/3"]).out, /^token=tok:acme\/site repo= /);
    assert.match(b.run(["api", "repos/acme/site/pulls/3/comments"]).out, /^token=tok:acme\/site repo= /);
    assert.match(b.run(["repo", "view", "acme/site"]).out, /^token=tok:acme\/site repo= /);
    assert.match(b.run(["repo", "view", "--json", "name", "acme/site"]).out, /^token=tok:acme\/site repo= /);
    assert.match(b.run(["repo", "clone", "git@github.com:acme/site.git"]).out, /^token=tok:acme\/site repo= /);
    assert.match(b.run(["pr", "view", "--", "https://github.com/acme/site/pull/3"]).out, /^token=tok:acme\/site repo= /);
    assert.match(b.run(["repo", "edit", "--description", "docs/setup", "acme/site"]).out, /^token=tok:acme\/site repo= /);
    // A help flag that is a flag's value is the value: the call still gets its token.
    assert.match(b.run(["pr", "comment", "7", "--body", "--help"]).out, /^token=tok:acme\/widgets /);
    // A URL that is a flag's value (a comment body) names nothing: the origin decides.
    assert.match(b.run(["pr", "comment", "7", "--body", "see https://github.com/acme/site/pull/3"]).out, /^token=tok:acme\/widgets repo=acme\/widgets /);
  } finally { b.done(); }
});

test("a refused token stops the call with the helper's reason; a call naming no repo still runs", () => {
  const b = box(true);
  try {
    const r = b.run(["pr", "view", "7"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /set up the GitHub App/);
    assert.equal(r.out, "");
    assert.equal(b.run(["--version"]).out, "token= repo= prompt=1 args=--version");
    assert.equal(b.run(["pr", "view", "--help"]).out, "token= repo= prompt=1 args=pr view --help");
    // Outside any clone, with no repo named: gh runs as it is (and says itself that it isn't signed in).
    assert.equal(b.run(["auth", "status"], b.dir).out, "token= repo= prompt=1 args=auth status");
  } finally { b.done(); }
});
