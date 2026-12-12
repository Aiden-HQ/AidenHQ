// .github/ci/mirror.sh: the mirror's reference for a Hub pin, and `up` starting compose from the mirror with Docker Hub as the fallback
// (a fake docker on PATH: no network).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = join(root, ".github/ci/mirror.sh");
const D = "sha256:" + "a".repeat(64);
const PIN = `pgvector/pgvector:1.0.0-pg18-trixie@${D}`;

test("a Hub pin maps to the same digest on ghcr under the org, whatever its Hub spelling", () => {
  const ref = (img: string) => execFileSync("bash", [script, "ref", img], { encoding: "utf8" }).trim();
  assert.equal(ref(PIN), `ghcr.io/aiden-hq/mirror-pgvector-pgvector@${D}`);
  assert.equal(ref(`docker.io/library/caddy:2.11.9@${D}`), `ghcr.io/aiden-hq/mirror-caddy@${D}`);
  assert.equal(spawnSync("bash", [script, "ref", "pgvector/pgvector:1.0.0"], { encoding: "utf8" }).status, 1, "a tag alone is no pin");
});

/** Runs `mirror.sh up` in a temp tree whose compose file names `PIN`; the fake docker's `up` fails while `FAIL_MIRROR` is set and the override is given. */
function up(failMirror: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "mirror-"));
  const bin = join(dir, "bin");
  execFileSync("mkdir", ["-p", bin, join(dir, "core")]);
  writeFileSync(join(dir, "core/compose.dev.yaml"), "");
  const log = join(dir, "log");
  const fake = `#!/usr/bin/env bash
case " $* " in
  *" config "*) echo '{"services":{"postgres":{"image":"${PIN}"}}}' ;;
  *" up "*) echo "up $*" >> "${log}"
    n=0 prev=; for a in "$@"; do if [ "$prev" = -f ]; then n=$((n+1)); [ $n = 2 ] && echo "override $(jq -r .services.postgres.image "$a")" >> "${log}"; fi; prev=$a; done
    [ $n -lt 2 ] || [ -z "$FAIL_MIRROR" ] ;;
esac
`;
  writeFileSync(join(bin, "docker"), fake);
  chmodSync(join(bin, "docker"), 0o755);
  const r = spawnSync("bash", [script, "up"], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...(failMirror ? { FAIL_MIRROR: "1" } : {}) } });
  return { status: r.status, ups: readFileSync(log, "utf8").trim().split("\n") };
}

test("up starts Postgres from the mirror, and from Docker Hub when the mirror cannot serve it", () => {
  const ok = up(false);
  assert.equal(ok.status, 0);
  assert.equal(ok.ups.length, 2);
  assert.match(ok.ups[0]!, /^up compose -f core\/compose\.dev\.yaml -f \S+ up -d --wait$/);
  assert.equal(ok.ups[1], `override ghcr.io/aiden-hq/mirror-pgvector-pgvector@${D}`, "the override names the mirror at the pin's digest");

  const down = up(true);
  assert.equal(down.status, 0);
  assert.equal(down.ups.length, 3);
  assert.equal(down.ups[2], "up compose -f core/compose.dev.yaml up -d --wait", "the retry is the plain file: Hub");
});
