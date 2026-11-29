// The box's `chromium` and `google-chrome` wrappers (images/agent-base/Dockerfile): each runs the pinned Chrome with the box's
// launch flags, headless among them. A job box has no display server, so a wrapper without `--headless` starts Chrome, which
// then exits before opening the debugging port an agent attaches a CDP client to. Chrome's own sandbox stays on: under gVisor it
// gives each renderer its pid and user namespace and a seccomp filter, and the wrapper must not bypass it. The step that writes
// the wrappers is run as Docker runs it (its line continuations joined, through `sh -c`), with `/opt/aidenhq/bin` and
// `/opt/chrome/chrome` pointed at a temp dir, then each written wrapper is executed and the flags it hands Chrome are read off a stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dockerfile = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../images/agent-base/Dockerfile"), "utf8");

// The one RUN that writes both wrappers, its line continuations joined the way Docker joins them before `sh -c`.
function wrappersStep() {
  const runs = dockerfile
    .replace(/\\\n/g, " ")
    .split("\n")
    .filter((l) => l.startsWith("RUN ") && /for c in chromium google-chrome;/.test(l));
  assert.equal(runs.length, 1, "the agent-base Dockerfile has one RUN writing both browser wrappers");
  return runs[0]!.slice(4);
}

test("the box's browser wrappers hand Chrome the launch flags and the caller's own, headless and sandboxed", () => {
  const dir = mkdtempSync(join(tmpdir(), "browser-wrappers-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // The stub Chrome records its argv; both it and the install prefix replace the image's absolute paths.
    const chrome = join(dir, "chrome");
    writeFileSync(chrome, `#!/bin/sh\nprintf '%s\\n' "$@"\n`);
    chmodSync(chrome, 0o755);
    const localbin = join(dir, "localbin");
    mkdirSync(localbin);
    const step = wrappersStep()
      .split("/opt/aidenhq/bin").join(bin)
      .split("/opt/chrome/chrome").join(chrome)
      .split("/usr/local/bin").join(localbin);
    const built = spawnSync("sh", ["-c", step], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(built.status, 0, `the wrapper step succeeds: ${built.stderr}`);

    for (const name of ["chromium", "google-chrome"]) {
      const wrapper = join(bin, name);
      const args = ["--remote-debugging-port=9222", "about:blank"];
      const r = spawnSync(wrapper, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
      assert.equal(r.status, 0, `${name} exits as its Chrome does: ${r.stderr}`);
      const flags = r.stdout.split("\n").filter(Boolean);
      // Headless, or Chrome exits at once in a box with no display and never opens the debugging port.
      assert.ok(flags.includes("--headless=new"), `${name} runs Chrome headless: ${flags.join(" ")}`);
      // Chrome's sandbox is not bypassed: the box is gVisor, not the reason a launch needs `--no-sandbox`, and the flag would
      // drop the renderer's pid/user namespace and seccomp filter.
      assert.ok(!flags.includes("--no-sandbox"), `${name} leaves Chrome's sandbox on: ${flags.join(" ")}`);
      // The box's other flags stay, and the caller's arguments come through unchanged after them.
      for (const f of ["--disable-dev-shm-usage", "--disable-gpu"]) assert.ok(flags.includes(f), `${name} keeps ${f}`);
      assert.deepEqual(flags.slice(-args.length), args, `${name} passes the caller's arguments last`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
