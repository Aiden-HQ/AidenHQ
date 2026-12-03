// The one definition of "is a runner instance enabled" (ops/host-metrics.sh, the declared set): the units systemd has loaded,
// filtered by is-enabled. An enabled instance has no unit file, only an install link, so list-unit-files never lists it; a
// stopped one is still loaded because its target wants it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");

test("the enabled runners are the loaded instances is-enabled reports enabled", async () => {
  const bin = mkdtempSync(join(tmpdir(), "runner-enabled-"));
  writeFileSync(join(bin, "systemctl"), `#!/usr/bin/env bash
case "$*" in
  *list-unit-files*) echo "aidenhq-ci-runner@.service indirect enabled" ;;
  *list-units*) printf 'aidenhq-ci-runner@1.service loaded active running r\\naidenhq-ci-runner@2.service loaded inactive dead r\\naidenhq-ci-runner@3.service loaded active running r\\naidenhq-ci-runner@4.service loaded inactive dead r\\n' ;;
  *is-enabled*) case "\${@: -1}" in *@1.service|*@2.service) echo enabled ;; *@3.service) echo disabled; exit 1 ;; *) echo masked; exit 1 ;; esac ;;
esac
`);
  chmodSync(join(bin, "systemctl"), 0o755);
  const out = await new Promise<string>((resolve, reject) => execFile("bash", ["-c", ". ops/lib/ci-runner-enabled.sh; ci_runner_enabled_units"], {
    cwd: repo, env: { PATH: `${bin}:/usr/bin:/bin` },
  }, (e, stdout, stderr) => (e ? reject(new Error(`${stdout}${stderr}`)) : resolve(stdout))));
  assert.deepEqual(out.split("\n").filter(Boolean), ["aidenhq-ci-runner@1.service", "aidenhq-ci-runner@2.service"], "a running-but-disabled and a masked instance are not declared");
});
