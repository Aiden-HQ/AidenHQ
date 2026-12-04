// The product repo a setup writes comes from the checkout's origin, only when that origin is github.com.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { conf, dry, person } from "./setup-plan.ts";

// A checkout of its own with a chosen origin: the product repo comes from the origin only when it is github.com.
// A mirror or archive install has a local path there, and writing it as product_repo fails warehouse's required setting.
const originPlan = (url: string) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../.."), repo = mkdtempSync(join(tmpdir(), "setup-origin-"));
  for (const name of readdirSync(root)) if (![".env", ".git", "config"].includes(name)) symlinkSync(join(root, name), join(repo, name));
  mkdirSync(join(repo, "config"));
  writeFileSync(join(repo, "config", "exposure"), "local\n");
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=setup", "-c", "user.email=setup@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "checkout"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", url], { cwd: repo });
  return dry(conf(person), "--checkout", repo, "--exposure", "local");
};

test("a non-GitHub origin falls back to the product this setup ships from", () => {
  // A host that merely ends in github.com is not GitHub, and neither is an origin with an extra path segment.
  for (const url of ["/srv/mirror/aidenhq-product.git", "file:///srv/mirror/git/repo.git", "https://evilgithub.com/o/n", "https://github.com/o/n/extra"]) {
    const out = originPlan(url);
    assert.ok(out.split("\n").includes("  + .env: AIDENHQ_PRODUCT_REPO=Aiden-HQ/AidenHQ"), `${url}\n${out}`);
  }
});

test("a github.com origin names the product repo, over https and git@", () => {
  const cases: Array<[string, string]> = [
    ["git@github.com:some-org/some-repo.git", "some-org/some-repo"],
    ["https://github.com/some-org/some-repo.git", "some-org/some-repo"],
    ["https://github.com/some-org/some-repo/", "some-org/some-repo"],
    ["ssh://git@github.com/some-org/some-repo.git", "some-org/some-repo"],
    ["https://alice@github.com/some-org/some-repo.git", "some-org/some-repo"], // a fork cloned with credentials
    ["https://x-access-token:abc@github.com/some-org/some-repo.git", "some-org/some-repo"],
    // A port is the scheme's, never part of owner/name: SSH over 443 is the form a network that blocks 22 gives you.
    ["ssh://git@github.com:22/some-org/some-repo.git", "some-org/some-repo"],
    ["ssh://git@ssh.github.com:443/some-org/some-repo.git", "some-org/some-repo"],
    ["git@ssh.github.com:some-org/some-repo.git", "some-org/some-repo"],
    ["https://github.com:443/some-org/some-repo.git", "some-org/some-repo"],
  ];
  for (const [url, want] of cases) {
    const out = originPlan(url);
    assert.ok(out.split("\n").includes(`  + .env: AIDENHQ_PRODUCT_REPO=${want}`), `${url}\n${out}`);
  }
});
