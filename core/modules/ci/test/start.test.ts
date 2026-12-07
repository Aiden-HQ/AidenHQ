// The runner image's entrypoint (runner/start.sh) against stub config.sh and run.sh: what it registers with, that the start
// file (with the registration token) is gone before registration and the token is not in the runner's environment, and that
// a bad start file runs nothing.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const START = join(import.meta.dir, "../runner/start.sh");
// Built, not written out: the modules' credential check reads this file as text.
const TOKEN = ["AAAREG", "ISTRATION", "0123456789"].join("");
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function world(lines: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ahq-start-"));
  roots.push(root);
  const runner = join(root, "home/runner");
  mkdirSync(join(root, "opt/aidenhq/start"), { recursive: true });
  mkdirSync(runner, { recursive: true });
  writeFileSync(join(root, "opt/aidenhq/start/runner"), `${lines.join("\n")}\n`, { mode: 0o644 });
  // config.sh records its argv (one per line) and whether the start file still existed; run.sh records its environment.
  writeFileSync(join(runner, "config.sh"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${root}/config.args"\nprintf '%s' "$ACTIONS_RUNNER_INPUT_TOKEN" > "${root}/config.token"\n[ -e "${root}/opt/aidenhq/start/runner" ] && echo present > "${root}/config.start" || echo gone > "${root}/config.start"\n`);
  writeFileSync(join(runner, "run.sh"), `#!/usr/bin/env bash\nenv > "${root}/run.env"\n`);
  chmodSync(join(runner, "config.sh"), 0o755);
  chmodSync(join(runner, "run.sh"), 0o755);
  const r = Bun.spawnSync(["bash", START], { env: { PATH: process.env.PATH ?? "", AIDENHQ_RUNNER_ROOT: root }, stdout: "pipe", stderr: "pipe" });
  const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : undefined);
  return { root, code: r.exitCode, stderr: r.stderr.toString(), args: read("config.args")?.trimEnd().split("\n"), token: read("config.token"), startAtConfig: read("config.start")?.trim(), runEnv: read("run.env"), allowed: read("opt/aidenhq/allowed"), startLeft: existsSync(join(root, "opt/aidenhq/start/runner")) };
}

const good = (o: { url?: string; group?: string; allowed?: string; token?: string } = {}) => [
  `url=${o.url ?? "https://github.com/Aiden-HQ"}`,
  `group=${o.group ?? ""}`,
  `allowed=${o.allowed ?? "aidenhq-alpha/* Aiden-HQ/AidenHQ"}`,
  `token=${o.token ?? TOKEN}`,
];

test("a runner registers ephemerally with the aidenhq label, its token gone before registration and out of the runner's environment", () => {
  const w = world(good());
  expect(w.code).toBe(0);
  const host = w.args?.[w.args.indexOf("--name") + 1] ?? "";
  expect(host.startsWith("aidenhq-")).toBe(true);
  expect(w.args).toEqual(["--unattended", "--ephemeral", "--disableupdate", "--url", "https://github.com/Aiden-HQ", "--name", host, "--labels", "aidenhq", "--work", "_work"]);
  // The token reaches config.sh in its environment, never its argv.
  expect(w.token).toBe(TOKEN);
  expect(w.args?.join(" ")).not.toContain(TOKEN);
  expect(w.startAtConfig).toBe("gone");
  expect(w.startLeft).toBe(false);
  expect(w.runEnv).toBeDefined();
  expect(w.runEnv).not.toContain(TOKEN);
  expect(w.allowed).toBe("aidenhq-alpha/*\nAiden-HQ/AidenHQ\n");
});

test("another org's runner joins the group it is given", () => {
  const w = world(good({ group: "ex44" }));
  expect(w.code).toBe(0);
  expect(w.args?.slice(-2)).toEqual(["--runnergroup", "ex44"]);
});

test("a bad start file runs nothing and leaves no start file", () => {
  const bad = [
    good({ url: "https://evil.example/Aiden-HQ" }),
    good({ url: "https://github.com/Aiden-HQ/AidenHQ" }),
    good({ allowed: "Aiden-HQ" }),
    good({ allowed: "../x/y" }),
    good({ allowed: "" }),
    good({ token: "" }),
    good({ group: "g;rm" }),
    [...good(), "extra=1"],
    [...good(), "token=again"],
    ["not a pair", ...good()],
  ];
  for (const lines of bad) {
    const w = world(lines);
    expect(w.code).not.toBe(0);
    expect(w.args).toBeUndefined();
    expect(w.runEnv).toBeUndefined();
    expect(w.startLeft).toBe(false);
  }
});

test("shell syntax in a value is data, never run", () => {
  for (const token of ["$(touch PWNED)", "`touch PWNED`", "x; touch PWNED", "x' ; touch PWNED; '"]) {
    const w = world(good({ token }));
    expect(w.code).toBe(0);
    expect(w.token).toBe(token);
    expect(existsSync(join(w.root, "home/runner/PWNED"))).toBe(false);
    expect(existsSync("PWNED")).toBe(false);
  }
  const w = world(good({ allowed: "a/* $(touch PWNED)/x" }));
  expect(w.code).not.toBe(0);
  expect(existsSync(join(w.root, "home/runner/PWNED"))).toBe(false);
});
