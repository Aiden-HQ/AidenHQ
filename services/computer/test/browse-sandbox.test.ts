// `aidenhq-browse` (images/engineer/bin/aidenhq-browse) and the box's browser: Chrome's own sandbox is kept in a job box, where
// gVisor gives each renderer its pid and user namespace and a seccomp filter, and turned off only for the host's install, where a
// laptop may refuse the sandbox. The image's wrappers launch Chrome the box's way (browser-wrappers.test.ts), so the box has one
// answer; this runs the script with a stub agent-browser and reads the AGENT_BROWSER_ARGS it hands Chrome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../images/engineer/bin/aidenhq-browse");

// A browser dir with Chrome; `host` adds the host install's own bin/agent-browser, else the box's agent-browser comes from PATH.
// The stub answers --version and records AGENT_BROWSER_ARGS on its next call, then fails, so the script stops after the launch.
function launchArgs(host: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "browse-sandbox-"));
  try {
    const chrome = join(dir, "chrome/chrome");
    mkdirSync(dirname(chrome));
    writeFileSync(chrome, "#!/bin/sh\n");
    chmodSync(chrome, 0o755);
    const record = join(dir, "args.txt");
    const stub = `#!/bin/sh\n[ "$1" = --version ] && { echo 0.41.2; exit 0; }\nprintf '%s' "$AGENT_BROWSER_ARGS" > '${record}'\nexit 1\n`;
    const ab = host ? join(dir, "bin/agent-browser") : join(dir, "agent-browser");
    mkdirSync(dirname(ab), { recursive: true });
    writeFileSync(ab, stub);
    chmodSync(ab, 0o755);
    const env: Record<string, string> = { PATH: `${dir}:${process.env.PATH}`, AIDENHQ_BROWSER_DIR: dir, HOME: dir };
    spawnSync(process.execPath, [SCRIPT, "http://127.0.0.1:9/", "--out", join(dir, "out")], { env, encoding: "utf8", timeout: 30_000 });
    assert.ok(existsSync(record), "the script launched its browser");
    return readFileSync(record, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a job box's aidenhq-browse leaves Chrome's sandbox on, like the box's wrappers", () => {
  const args = launchArgs(false);
  assert.ok(!args.split(",").includes("--no-sandbox"), `the box keeps the sandbox: ${args}`);
  assert.ok(args.split(",").includes("--disable-dev-shm-usage"), `and the box's shm flag: ${args}`);
});

test("the host install's aidenhq-browse keeps --no-sandbox, where a laptop may refuse it", () => {
  const args = launchArgs(true);
  assert.ok(args.split(",").includes("--no-sandbox"), `the host's launch keeps the bypass: ${args}`);
});
