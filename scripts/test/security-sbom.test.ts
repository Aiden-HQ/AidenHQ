// ops/security-sbom.sh with a fake `docker` on PATH: the syft invocations it would run are read back from the fake's log,
// so a scan's scope is its argument list, not an inference from the script's text.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test as nodeTest } from "bun:test";
import { fileURLToPath } from "node:url";

// Every test has its own temp dir, fake PATH and lock file, so they run side by side: the tests are collected here and
// registered in one concurrent suite at the end.
const tests: [string, any, any?][] = [];
const test = (...args: [string, any, any?]) => { tests.push(args); };

const NOT_LINUX = process.platform !== "linux" && "ops/security-sbom.sh needs bash 4 (declare -A); macOS ships bash 3.2";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "../../ops/security-sbom.sh");

type Container = { id: string; image: string; config: string; label?: string; project?: string; service?: string; computer?: string; descriptor?: unknown };
type Tag = { id: string; pin: string };

// The fake daemon, driven by the files named in the environment: containers (id, .Image, .Config.Image, compose label,
// manifest descriptor), tags (ref, top-level id, platform manifest), the image ids it still holds, and per-reference
// inspect errors. Every `run` and `export` is logged, and a syft run writes the syft-json a real one would (its platform).
const FAKE_DOCKER = String.raw`#!/usr/bin/env bash
case "$1" in run|export) printf '%s\n' "$*" >> "$CALLS" ;; esac
# With FAKE_UP, a scan is recorded as having seen that path still there.
[ "$1" = run ] && [ -n "$FAKE_UP" ] && [ -e "$FAKE_UP" ] && echo up >> "$CALLS"
case "$1" in
  version) printf 'linux/amd64\n' ;;
  ps) [ "$PS_FAILS" = 1 ] && { echo "Error response from daemon: cannot list containers" >&2; exit 1; }; cut -f1 "$CONTAINERS" ;;
  rm) exit 0 ;;
  inspect)
    if [ "$2" = --size ]; then echo "@@{CONTAINER_SIZE:-1048576}"; exit 0; fi
    if [[ "$3" == *aidenhq.oneoff* ]]; then echo "Error: No such object: $4" >&2; exit 1; fi
    for bad in @@{INSPECT_FAILS:-}; do [ "$bad" = "$4" ] && { echo "Error response from daemon: cannot inspect $4: EOF" >&2; exit 1; }; done
    row="$(awk -F '\t' -v id="$4" '$1 == id { print; exit }' "$CONTAINERS")"
    [ -n "$row" ] || { echo "Error: No such container: $4" >&2; exit 1; }
    if [[ "$3" == *ImageManifestDescriptor* ]]; then printf '%s\n' "$row" | tr '\t' ' '; else printf '%s\n' "$row" | cut -f1-7 | tr '\t' ' '; fi ;;
  image)
    if [ "$2" = ls ]; then cut -f1 "$TAGS"; exit 0; fi
    if [ "$2" = save ]; then
      printf '%s\n' "$*" >> "$CALLS"
      shift 2; plat=""; file=""
      while [ "$#" -gt 1 ]; do case "$1" in --platform) plat="$2"; shift 2 ;; -o) file="$2"; shift 2 ;; *) shift ;; esac; done
      [ -n "$FAKE_SAVE_ERR" ] && { echo "$FAKE_SAVE_ERR" >&2; exit 1; }
      # FAKE_SAVE_ERR_ONCE: the first save fails for a reason more room cannot fix (the image vanished), later ones succeed.
      if [ -n "$FAKE_SAVE_ERR_ONCE" ] && [ ! -e "$SAVE_COUNT.once" ]; then
        : > "$SAVE_COUNT.once"; echo "$FAKE_SAVE_ERR_ONCE" >&2; exit 1
      fi
      # FAKE_SAVE_FAILS: how many saves fail as if the cap stopped them, for a save retried after the batch is reclaimed.
      # The archive reaches ulimit -f (sparse, so it costs nothing to build) and the message is docker's Go CLI's EFBIG
      # text, not the shell's SIGXFSZ one: the retry must key on the cap, not on an error string.
      if [ -n "$FAKE_SAVE_FAILS" ]; then
        n="$(cat "$SAVE_COUNT" 2>/dev/null || echo 0)"; n=$((n + 1)); echo "$n" > "$SAVE_COUNT"
        if [ "$n" -le "$FAKE_SAVE_FAILS" ]; then
          truncate -s $(( $(ulimit -f) * 512 )) "$file" 2>/dev/null || : > "$file"
          echo "write $file: file too large" >&2; exit 1
        fi
      fi
      printf '%s\n' "$plat" > "$file"; exit 0
    fi
    shift 2; plat=""
    [ "$1" = --platform ] && { plat="$2"; shift 2; }
    ref="@@{@: -1}"
    err="$(awk -F '\t' -v r="$ref" '$1 == r { print $2; exit }' "$INSPECT_ERR")"
    [ -n "$err" ] && { echo "$err" >&2; exit 1; }
    line="$(awk -F '\t' -v r="$ref" '$1 == r { print $2 "\t" $3; exit }' "$TAGS")"
    if [ -n "$line" ]; then
      if [ -n "$plat" ]; then printf '%s\n' "@@{line#*$'\t'}"; else printf '%s\n' "@@{line%%$'\t'*}"; fi
      exit 0
    fi
    if grep -qxF -- "$ref" "$HELD"; then printf '%s\n' "$ref"; exit 0; fi
    echo "Error response from daemon: No such image: $ref" >&2; exit 1 ;;
  export)
    cid="@@{@: -1}"; shift; file=""
    while [ "$#" -gt 0 ]; do case "$1" in -o) file="$2"; shift 2 ;; *) shift ;; esac; done
    d="$(mktemp -d)"; mkdir -p "$d/etc"; printf 'ID=debian\n' > "$d/etc/os-release"
    ( cd "$d" && tar -cf "$file" etc/os-release )
    # A hostile export: a symlink out of the tree, then an entry beneath it.
    if [ "$cid" = cbad ]; then
      ln -s /tmp/outside "$d/app"; mkdir "$d/other"; mkdir "$d/other/app"; : > "$d/other/app/file"
      ( cd "$d" && tar -cf "$file" app && cd other && tar -rf "$file" app/file )
    fi
    rm -rf "$d"; exit 0 ;;
  run)
    [ "$FAKE_RUN_FAILS" = 1 ] && { echo "Error response from daemon: cannot start syft" >&2; exit 1; }
    outm=""; plat=""; prev=""
    for a in "$@"; do
      case "$a" in *:/out) outm="@@{a%:/out}" ;; *:/image.tar:ro) plat="$(cat "@@{a%:/image.tar:ro}")" ;; esac
      prev="$a"
    done
    arch="@@{plat#*/}"; arch="@@{arch%%/*}"; [ -n "$FAKE_SYFT_ARCH" ] && arch="$FAKE_SYFT_ARCH"
    for a in "$@"; do case "$a" in syft-json=/out/*) printf '{"source":{"metadata":{"os":"linux","architecture":"%s"}}}\n' "@@{arch:-amd64}" > "$outm/@@{a#syft-json=/out/}" ;; esac; done ;;
esac
exit 0
`.replaceAll("@@{", "${");

/**
 * The script against the given running containers, a throwaway data dir and a logging `docker`. \`tags\` maps a reference
 * to the top-level image id and the platform manifest it names now; \`held\` lists the image ids the daemon still holds
 * (default: every container's \`.Image\` and every tag's id); \`computers\` is config/computers.json's \`image\` (undefined: the
 * first container's tag, null: no file); \`scope\` is config/security-scope.json (default: the product in scope).
 */
async function run(env: Record<string, string> = {}, {
  containers = [{ id: "c1", image: "sha256:idx1", config: "aidenhq/board:local", descriptor: { digest: "sha256:man1", platform: { architecture: "amd64", os: "linux" } } }] as Container[],
  tags = { "aidenhq/board:local": { id: "sha256:idx1", pin: "sha256:man1" } } as Record<string, Tag>,
  computers = undefined as string | null | undefined,
  scope = { scan_product: true, own_services: [], product_apps: [] } as { scan_product: boolean; own_services: string[]; product_apps: string[] },
  held = undefined as string[] | undefined,
  inspectErrors = {} as Record<string, string>,
  seed = undefined as ((data: string) => void) | undefined,
  scriptPath = undefined as string | undefined,
  scriptEnv = {} as Record<string, string> | ((data: string) => Record<string, string>),
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "security-sbom-"));
  mkdirSync(join(dir, "bin"), { recursive: true });
  // The Docker socket's group for `stat -c %g /var/run/docker.sock`; everything else is the real stat.
  writeFileSync(join(dir, "bin/stat"), "#!/usr/bin/env bash\nif [ \"$1\" = -c ] && [ \"$2\" = %g ]; then echo 0; exit 0; fi\nexec /usr/bin/stat \"$@\"\n");
  // `df -Pk <dir>`: the fake filesystem's free space in 1K blocks, so a test can put the pass under the floor. With
  // FAKE_RECLAIM_CHECK it also grows by FAKE_RECLAIM_KB once that path is gone (and FAKE_RECLAIM_ALSO is not present, when a
  // test names the path a rename would move the batch to), as a real disk does when the pass removes the batch it replaces.
  writeFileSync(join(dir, "bin/df"), "#!/usr/bin/env bash\nfree=${FAKE_FREE_KB:-400000000}\nif [ -n \"$FAKE_RECLAIM_CHECK\" ] && [ ! -e \"$FAKE_RECLAIM_CHECK\" ] && { [ -z \"$FAKE_RECLAIM_ALSO\" ] || [ ! -e \"$FAKE_RECLAIM_ALSO\" ]; }; then free=$((free + ${FAKE_RECLAIM_KB:-0})); fi\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/md2 481000000 1 %s 1%% /\\n' \"$free\"\n");
  // `du -sk <dir>` for the batch the pass replaces: FAKE_DU_KB is the size of a data/modules/security/sbom/current in a
  // test, so the reclaim that keeps a pass above the floor is exact without writing gigabytes; every other read is real.
  writeFileSync(join(dir, "bin/du"), "#!/usr/bin/env bash\nif [ -n \"$FAKE_DU_KB\" ] && [ \"${2%/}\" = \"$AIDENHQ_DATA_DIR/modules/security/sbom/current\" ]; then printf '%s\\t%s\\n' \"$FAKE_DU_KB\" \"$2\"; exit 0; fi\nexec /usr/bin/du \"$@\"\n");
  writeFileSync(join(dir, "bin/docker"), FAKE_DOCKER);
  // `gzip` for the reclaim's batch archive: FAKE_ARCHIVE_KB is the archive's size (as if incompressible), and the write is
  // stopped by `ulimit -f` (512-byte blocks) when it does not fit, as a real gzip is at end of space. It says so and exits,
  // without writing the size it claims. Unset, every other read is the real gzip.
  writeFileSync(join(dir, "bin/gzip"), "#!/usr/bin/env bash\n[ -n \"$FAKE_ARCHIVE_KB\" ] || exec /usr/bin/gzip \"$@\"\nlimit=\"$(ulimit -f 2>/dev/null || echo unlimited)\"\nprintf 'x'\nif [ \"$limit\" != unlimited ] && [ $((limit * 512)) -lt $((FAKE_ARCHIVE_KB * 1024)) ]; then echo 'gzip: stdout: No space left on device' >&2; exit 1; fi\n");
  for (const f of ["stat", "df", "du", "docker", "gzip"]) chmodSync(join(dir, "bin", f), 0o755);
  const files = { containers: join(dir, "containers"), tags: join(dir, "tags"), held: join(dir, "held"), errs: join(dir, "inspect-errors") };
  writeFileSync(files.containers, containers.map((c) => [c.id, c.image, c.config, c.label ?? "-", c.project ?? "aidenhq", c.service ?? "board", c.computer ?? "-", JSON.stringify(c.descriptor ?? null)].join("\t")).join("\n") + "\n");
  writeFileSync(files.tags, Object.entries(tags).map(([ref, t]) => `${ref}\t${t.id}\t${t.pin}`).join("\n") + "\n");
  writeFileSync(files.held, (held ?? [...containers.map((c) => c.image), ...Object.values(tags).map((t) => t.id)]).join("\n") + "\n");
  writeFileSync(files.errs, Object.entries(inspectErrors).map(([ref, e]) => `${ref}\t${e}`).join("\n") + "\n");
  const scriptPath_ = scriptPath ?? isolatedCheckout(dir).scriptPath;
  const checkout = dirname(dirname(scriptPath_));
  mkdirSync(join(checkout, "config"), { recursive: true });
  const computersFile = join(checkout, "config/computers.json");
  if (computers === null) rmSync(computersFile, { force: true });
  else writeFileSync(computersFile, JSON.stringify(computers === undefined ? (containers.length ? { image: containers[0]!.config } : {}) : { image: computers }));
  writeFileSync(join(checkout, "config/security-scope.json"), JSON.stringify(scope));
  const calls = join(dir, "calls");
  const data = join(dir, "data");
  mkdirSync(data, { recursive: true });
  if (seed) seed(data);
  const r = await new Promise<{ status: any; out: string }>((resolve) => {
    execFile("bash", [scriptPath_], {
      cwd: dirname(scriptPath_),
      env: {
        ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, CALLS: calls, AIDENHQ_DATA_DIR: data, AIDENHQ_INSTANCE_DIR: "",
        CONTAINERS: files.containers, TAGS: files.tags, HELD: files.held, INSPECT_ERR: files.errs, PS_FAILS: "", FAKE_SYFT_ARCH: "", FAKE_SAVE_ERR: "", FAKE_SAVE_ERR_ONCE: "", FAKE_RUN_FAILS: "", SAVE_COUNT: join(dir, "save-count"),
        ...(typeof scriptEnv === "function" ? scriptEnv(data) : scriptEnv), ...env,
      },
    }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, out: `${stdout}${stderr}` }));
  });
  const current = join(data, "modules/security/sbom/current");
  const batchRaw = existsSync(join(current, "targets.tsv")) ? readFileSync(join(current, "targets.tsv"), "utf8") : null;
  const targets = batchRaw ? batchRaw.split("\n").filter(Boolean).map((l) => l.split("\t")) : [];
  return {
    ...r, targets, batchRaw, dir, data, complete: existsSync(join(current, "images.complete")),
    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [],
  };
}

/** One target's syft run: the whole argument line. */
function syft(calls: string[], target: string) {
  const found = calls.find((c) => c.startsWith("run ") && c.includes(`--source-name ${target} `));
  assert.ok(found, `no syft run for ${target}:\n${calls.join("\n")}`);
  return { line: found, excludes: [...found.matchAll(/--exclude (\S+)/g)].map((m) => m[1]) };
}
const rows = (targets: string[][]) => targets.map((t) => t.join("\t")).join("\n");
const sentinel = "host\t-\told pass\t\n";
const seedPrevious = (data: string) => {
  const dir = join(data, "modules/security/sbom/current");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "targets.tsv"), sentinel);
};

// A previous batch holding a scanned target and the file whose removal is watched: `du` reports it at FAKE_DU_KB, the room
// a disk just under the floor does not have without it.
const seedPreviousWithTree = (data: string) => {
  seedPrevious(data);
  writeFileSync(join(data, "modules/security/sbom/current/previous.json"), "{}\n");
};

test("security-sbom: each image is scanned by its id on the platform it runs, keyed so findings keep their names", { skip: NOT_LINUX }, async () => {
  const amd64 = { architecture: "amd64", os: "linux" };
  const { status, out, targets, calls, complete } = await run({}, {
    containers: [
      // Created from a tag that still names it: the tag is the key.
      { id: "c1", image: "sha256:idx1", config: "aidenhq/board:local", descriptor: { digest: "sha256:man1", platform: amd64 } },
      // Created from an id, so the id is the key.
      { id: "c2", image: "sha256:idx2", config: "sha256:idx2", descriptor: { digest: "sha256:man2", platform: amd64 } },
      // An emulated variant of an image: always suffixed with its platform.
      { id: "c3", image: "sha256:idx3", config: "sha256:idx3", descriptor: { digest: "sha256:man3", platform: { architecture: "arm64", os: "linux" } } },
      // The tag was rebuilt since: it names another image now, so it is not this container's key.
      { id: "c4", image: "sha256:old4", config: "aidenhq/slack:local", descriptor: { digest: "sha256:man4", platform: amd64 } },
    ],
    tags: {
      "aidenhq/board:local": { id: "sha256:idx1", pin: "sha256:man1" },
      "aidenhq/slack:local": { id: "sha256:new4", pin: "sha256:man9" },
      "aidenhq/computer:h1": { id: "sha256:idxb", pin: "sha256:manb" },
    },
    computers: "aidenhq/computer:h1",
  });
  assert.equal(status, 0, out);
  const row = (t: string) => targets.find((r) => r[0] === t);
  for (const t of ["image:aidenhq/board:local", "image:sha256:idx2", "image:sha256:man3@linux/arm64", "image:sha256:old4", "image:aidenhq/computer:h1"]) {
    assert.ok(row(t) && row(t)![1] !== "-", `${t} has a scan:\n${rows(targets)}`);
  }
  // Saved by immutable id with the platform the container runs (a configured image no container runs by the id its tag
  // names), and scanned as an archive: a local read, so syft never gets the socket and can't pull.
  const saved = (id: string, plat: string) => assert.ok(calls.some((c) => new RegExp(`^image save --platform ${plat} -o \\S+ ${id}$`).test(c)), `no save of ${id} on ${plat}:\n${calls.join("\n")}`);
  saved("sha256:idx1", "linux/amd64");
  saved("sha256:idx3", "linux/arm64");
  saved("sha256:idxb", "linux/amd64");
  assert.match(syft(calls, "image:aidenhq/board:local").line, / scan docker-archive:\/image\.tar /);
  assert.ok(!calls.some((c) => c.startsWith("run ") && c.includes("docker.sock")), "the Docker socket is never handed to syft");
  assert.ok(complete, "every running and configured image has a row, so the batch says its inventory is complete");
});

test("security-sbom: with the product out of scope its targets are lines with the reason; the install's own are scanned", { skip: NOT_LINUX }, async () => {
  const amd64 = { architecture: "amd64", os: "linux" };
  const { status, out, targets, calls, complete } = await run({}, {
    containers: [
      { id: "c1", image: "sha256:idx1", config: "aidenhq/board:local", descriptor: { digest: "sha256:man1", platform: amd64 } },
      { id: "c2", image: "sha256:idx2", config: "aidenhq/mine-svc:local", service: "mine-svc", descriptor: { digest: "sha256:man2", platform: amd64 } },
      { id: "c3", image: "sha256:idx3", config: "app-velocity/app", project: "app-velocity", service: "app", descriptor: { digest: "sha256:man3", platform: amd64 } },
      { id: "c6", image: "sha256:idx6", config: "app-warehouse/postgres", project: "app-warehouse", service: "postgres", descriptor: { digest: "sha256:man6", platform: amd64 } },
      // An agent computer (the launcher's label) runs the product's image; a container started by hand is the host's own.
      { id: "c4", image: "sha256:idxe", config: "aidenhq/computer:h2", project: "-", service: "-", computer: "1", descriptor: { digest: "sha256:mane", platform: amd64 } },
      { id: "c5", image: "sha256:idx5", config: "acme/tool:1", project: "-", service: "-", descriptor: { digest: "sha256:man5", platform: amd64 } },
    ],
    tags: {
      "aidenhq/board:local": { id: "sha256:idx1", pin: "sha256:man1" },
      "aidenhq/mine-svc:local": { id: "sha256:idx2", pin: "sha256:man2" },
      "app-velocity/app": { id: "sha256:idx3", pin: "sha256:man3" },
      "app-warehouse/postgres": { id: "sha256:idx6", pin: "sha256:man6" },
      "aidenhq/computer:h2": { id: "sha256:idxe", pin: "sha256:mane" },
      "acme/tool:1": { id: "sha256:idx5", pin: "sha256:man5" },
      "aidenhq/computer:h1": { id: "sha256:idxb", pin: "sha256:manb" },
    },
    computers: "aidenhq/computer:h1",
    scope: { scan_product: false, own_services: ["mine-svc"], product_apps: ["warehouse"] },
  });
  assert.equal(status, 0, out);
  const row = (t: string) => targets.find((r) => r[0] === t);
  for (const t of ["image:aidenhq/board:local", "image:aidenhq/computer:h1", "image:aidenhq/computer:h2", "image:app-warehouse/postgres", "repo:product"]) {
    assert.match(row(t)?.[4] ?? "", /^product: /, `${t} is out of scope:\n${rows(targets)}`);
    assert.ok(!calls.some((c) => c.startsWith("run ") && c.includes(`--source-name ${t} `)), `${t} was scanned`);
  }
  for (const t of ["image:aidenhq/mine-svc:local", "image:app-velocity/app", "image:acme/tool:1", "host"]) assert.ok(row(t) && row(t)![1] !== "-", `${t} has a scan:\n${rows(targets)}`);
  assert.ok(syft(calls, "host").excludes.includes("./opt/aidenhq/kernel/**"), "the kernel exports are the product's");
  assert.ok(complete, "an out-of-scope image still counts as listed");
});

test("security-sbom: a pruned image record is scanned from the container's own filesystem; an inspect that never answered is a line", { skip: NOT_LINUX }, async () => {
  const amd64 = { architecture: "amd64", os: "linux" };
  const { status, out, targets, calls, data } = await run({}, {
    containers: [
      { id: "c2", image: "sha256:gone", config: "sha256:gone", descriptor: { digest: "sha256:man2", platform: amd64 } },
      { id: "c6", image: "sha256:gone", config: "sha256:gone", descriptor: { digest: "sha256:man2", platform: amd64 } },
      // Another index over the same platform manifest, also gone: its container is the same image's other replica.
      { id: "c7", image: "sha256:gone2", config: "sha256:gone2", descriptor: { digest: "sha256:man2", platform: amd64 } },
      { id: "c3", image: "sha256:slow", config: "sha256:slow", descriptor: { digest: "sha256:man3", platform: amd64 } },
      // The index record is gone but the platform manifest is still held (a tag names it): scanned as an image, by that id.
      { id: "c5", image: "sha256:idx5", config: "aidenhq/kept:local", descriptor: { digest: "sha256:man5", platform: amd64 } },
      // Neither is a record, but a tagged index still holds the exact platform manifest: saved by that index's id.
      { id: "c8", image: "sha256:idx8gone", config: "aidenhq/idx:local", descriptor: { digest: "sha256:man8", platform: amd64 } },
    ],
    tags: { "aidenhq/computer:h1": { id: "sha256:idxb", pin: "sha256:manb" }, "aidenhq/kept:local": { id: "sha256:idx5gone", pin: "sha256:man5" }, "aidenhq/idx:local": { id: "sha256:idx8", pin: "sha256:man8" } },
    held: ["sha256:slow", "sha256:idxb", "sha256:man5"],
    computers: "aidenhq/computer:h1",
    inspectErrors: { "sha256:slow": "Error response from daemon: context deadline exceeded" },
  });
  assert.equal(status, 0, out);
  // Each replica of the gone image is its own SBOM under the one target, so a finding only one has is not settled by the other.
  const gone = targets.filter((t) => t[0] === "image:sha256:gone");
  assert.deepEqual(gone.map((t) => [t[1] !== "-", t[3]]), [[true, "container:c2"], [true, "container:c6"], [true, "container:c7"]], `scanned from each container, named in the commit column:\n${rows(targets)}`);
  assert.match(syft(calls, "image:sha256:gone").line, / scan dir:\/src /);
  const slow = targets.find((t) => t[0] === "image:sha256:slow");
  assert.ok(slow && slow[1] === "-" && /context deadline exceeded/.test(slow[2]!), `a daemon that did not answer is a line to retry:\n${rows(targets)}`);
  assert.ok(calls.some((c) => /^image save --platform linux\/amd64 -o \S+ sha256:man5$/.test(c)), "the held manifest is saved by its id");
  assert.ok(calls.some((c) => /^image save --platform linux\/amd64 -o \S+ sha256:idx8$/.test(c)), "a tagged index holding the manifest is saved by its id, not exported");
  assert.deepEqual(calls.filter((c) => c.startsWith("export ")).map((c) => c.split(" ").pop()), ["c2", "c6", "c7"], "only the containers whose image is gone were exported");
  assert.deepEqual(readdirSync(join(data, "modules/security")).filter((f) => f.includes("export")), [], "no container tar or root is left in data/");
});

test("security-sbom: a container export that writes beneath its own symlink is a line, never extracted", { skip: NOT_LINUX }, async () => {
  const { status, out, targets, calls } = await run({}, {
    containers: [{ id: "cbad", image: "sha256:evil", config: "sha256:evil", descriptor: { digest: "sha256:manevil", platform: { architecture: "amd64", os: "linux" } } }],
    tags: {},
    held: [],
  });
  assert.equal(status, 0, out);
  const bad = targets.find((t) => t[0] === "image:sha256:evil" && /beneath a symlink/.test(t[2]!));
  assert.ok(bad && bad[1] === "-", rows(targets));
  assert.ok(!calls.some((c) => c.startsWith("run ") && c.includes("/cbad:/src")), "the hostile root is never scanned");
});

test("security-sbom: under the free-space floor an image is a skipped line, and an image of another platform than the running one is a line", { skip: NOT_LINUX }, async () => {
  // A container export that cannot fit above the floor is a skipped line, while a target that does fit still scans.
  const low = await run({ CONTAINER_SIZE: String(200 * 1073741824) }, {
    containers: [{ id: "c1", image: "sha256:gone", config: "sha256:gone", descriptor: { digest: "sha256:man1", platform: { architecture: "amd64", os: "linux" } } }],
    tags: { "aidenhq/computer:h1": { id: "sha256:idxb", pin: "sha256:manb" } },
    computers: "aidenhq/computer:h1",
    held: [],
  });
  assert.equal(low.status, 0, low.out);
  const line = low.targets.find((t) => t[0] === "image:sha256:gone");
  assert.ok(line && line[1] === "-" && /does not fit above the 30 GB floor/.test(line[2]!), rows(low.targets));
  assert.ok(low.complete, "an error line is still a row");
  // The oversized container is what the floor refuses: the configured image has room and is scanned, so the assertion
  // names the container's export and the oversized image, not every image target.
  assert.ok(!low.calls.some((c) => c.startsWith("export ")), `the oversized container was not exported:\n${low.calls.join("\n")}`);
  assert.ok(!low.calls.some((c) => c.startsWith("run ") && c.includes("--source-name image:sha256:gone")), "the oversized image was not scanned");
  assert.ok(low.calls.some((c) => c.startsWith("run ") && c.includes("--source-name host ")), "the target that fits still scans");

  // A save that fails (the image vanished, or it outgrew the capped write) is a line and leaves no archive behind.
  const gone = await run({ FAKE_SAVE_ERR: "Error response from daemon: No such image: sha256:idx1" });
  const saveLine = gone.targets.find((t) => t[0] === "image:aidenhq/board:local");
  assert.ok(saveLine && saveLine[1] === "-" && /docker image save: .*No such image/.test(saveLine[2]!), rows(gone.targets));
  assert.ok(!gone.calls.some((c) => c.startsWith("run ") && c.includes("--source-name image:")), "nothing was scanned");

  const wrong = await run({ FAKE_SYFT_ARCH: "arm64" });
  const mismatch = wrong.targets.find((t) => t[0] === "image:aidenhq/board:local");
  assert.ok(mismatch && mismatch[1] === "-" && /not the running linux\/amd64/.test(mismatch[2]!), rows(wrong.targets));
});

test("security-sbom: the floor counts the batch the pass replaces, which is deleted only when a target needs its room", { skip: NOT_LINUX }, async () => {
  // 29.7 GiB free (30,844,160 KiB) is under the 30 GB floor, but the 2 GiB batch in current/ becomes prev/ this pass
  // removes: with it, the pass has room and scans rather than skipping every target and then deleting that batch. That
  // batch is deleted only at the first target that needs the room, which is the scan the fake docker reports on.
  let data = "";
  const big = await run({ FAKE_FREE_KB: String(30 * 1048576 - 300 * 1024), FAKE_DU_KB: String(2048 * 1024) }, {
    seed: (d) => { data = d; seedPreviousWithTree(d); },
    scriptEnv: (d) => ({
      FAKE_RECLAIM_CHECK: join(d, "modules/security/sbom/current"),
      FAKE_RECLAIM_KB: String(2048 * 1024),
      FAKE_UP: join(d, "modules/security/sbom/current/previous.json"),
    }),
  });
  assert.equal(big.status, 0, big.out);
  assert.ok(!/under the 30 GB floor/.test(rows(big.targets)), `no target was skipped for room:\n${rows(big.targets)}`);
  assert.ok(big.calls.some((c) => c.startsWith("run ") && c.includes("--source-name image:aidenhq/board:local")), `the image was scanned:\n${big.calls.join("\n")}`);
  assert.ok(!big.calls.includes("up"), `the batch it replaced was gone before the scan that needed its room:\n${big.calls.join("\n")}`);
  assert.ok(!existsSync(join(data, "modules/security/sbom/current/previous.json")) && !existsSync(join(data, "modules/security/sbom/prev/previous.json")), "the batch it replaced was reclaimed");
  assert.ok(big.targets.every((t) => t[1] !== "-" || /not the running/.test(t[2]!)), `every target scanned:\n${rows(big.targets)}`);
});

test("security-sbom: a reclaim only frees room by removing the batch, not renaming it on the same filesystem", { skip: NOT_LINUX }, async () => {
  // Free space is below the floor and the batch in current/ is what the pass can reclaim, but nothing is freed until the
  // batch's blocks are actually gone: the fake df grows only once current/ itself is gone and nothing sits at held/, where a
  // rename would put the tree (a rename frees no blocks), so the scan must start only after the tree is really gone.
  let data = "";
  const big = await run({ FAKE_FREE_KB: String(28.5 * 1048576), FAKE_DU_KB: String(2048 * 1024) }, {
    seed: (d) => { data = d; seedPreviousWithTree(d); },
    scriptEnv: (d) => ({
      FAKE_RECLAIM_CHECK: join(d, "modules/security/sbom/current"),
      FAKE_RECLAIM_ALSO: join(d, "modules/security/sbom/held"),
      FAKE_RECLAIM_KB: String(2048 * 1024),
      FAKE_UP: join(d, "modules/security/sbom/current/previous.json"),
    }),
  });
  assert.equal(big.status, 0, big.out);
  assert.ok(!/under the 30 GB floor/.test(rows(big.targets)), `no target was skipped for room:\n${rows(big.targets)}`);
  assert.ok(big.calls.some((c) => c.startsWith("run ") && c.includes("--source-name host ")), `the host was scanned after the reclaim:\n${big.calls.join("\n")}`);
  assert.ok(!big.calls.includes("up"), `a target started while the batch it needed the room of was still in current/:\n${big.calls.join("\n")}`);
});

test("security-sbom: an image save the cap stops is retried once the batch it replaces is reclaimed", { skip: NOT_LINUX }, async () => {
  // 31 GiB free leaves a 512 MiB cap, so the first save of the image is stopped by the cap; with the 2 GiB batch in current/
  // reclaimed the cap (and the room) is enough, and the image is scanned instead of being a failed row.
  let data = "";
  const saved = await run({ FAKE_FREE_KB: String(31 * 1048576), FAKE_DU_KB: String(2048 * 1024), FAKE_SAVE_FAILS: "1" }, {
    tags: { "aidenhq/board:local": { id: "sha256:idx1", pin: "sha256:man1" }, "aidenhq/computer:h1": { id: "sha256:idxb", pin: "sha256:manb" } },
    computers: "aidenhq/computer:h1",
    seed: (d) => { data = d; seedPreviousWithTree(d); },
    scriptEnv: (d) => ({
      FAKE_RECLAIM_CHECK: join(d, "modules/security/sbom/current"),
      FAKE_RECLAIM_KB: String(2048 * 1024),
    }),
  });
  assert.equal(saved.status, 0, saved.out);
  const saves = (id: string) => saved.calls.filter((c) => c.startsWith("image save ") && c.endsWith(` ${id}`));
  assert.equal(saves("sha256:idx1").length, 2, `the board image's save was tried again:\n${saved.calls.join("\n")}`);
  assert.equal(saves("sha256:idxb").length, 1, `a save that fits is not retried:\n${saved.calls.join("\n")}`);
  const row = saved.targets.find((t) => t[0] === "image:aidenhq/board:local");
  assert.ok(row && row[1] !== "-", `the image has a scan:\n${rows(saved.targets)}`);
  assert.ok(!existsSync(join(data, "modules/security/sbom/current/previous.json")), "the batch it replaced was reclaimed for the retry");
});

test("security-sbom: a save that fails after the batch is reclaimed keeps that batch when nothing else scans", { skip: NOT_LINUX }, async () => {
  // 28.5 GiB free is under the floor, so the image's save needs the 2 GiB batch in current/ moved aside to run; it then fails
  // as a vanished image does, and every syft run fails too, so nothing scans: the pass must leave the last good batch exactly
  // where the scanner reads it (current/ and its marker rows), not delete it for the room it took.
  let data = "";
  const failed = await run({ FAKE_FREE_KB: String(28.5 * 1048576), FAKE_DU_KB: String(2048 * 1024), FAKE_SAVE_ERR: "Error response from daemon: No such image: sha256:idx1", FAKE_RUN_FAILS: "1" }, {
    seed: (d) => { data = d; seedPreviousWithTree(d); },
    scriptEnv: (d) => ({
      FAKE_RECLAIM_CHECK: join(d, "modules/security/sbom/current"),
      FAKE_RECLAIM_KB: String(2048 * 1024),
    }),
  });
  assert.equal(failed.status, 0, failed.out);
  assert.match(failed.out, /no target scanned; keeping the previous batch/);
  assert.equal(failed.batchRaw, sentinel, `the previous batch is left exactly as it was:\n${failed.out}`);
  assert.ok(existsSync(join(data, "modules/security/sbom/current/previous.json")), "the torn batch's files are back in current/");
  assert.ok(!existsSync(join(data, "modules/security/sbom/held.tar.gz")) && !existsSync(join(data, "modules/security/sbom/prev")), "nothing is left set aside");
  assert.ok(!failed.calls.some((c) => c.startsWith("run ") && c.includes("--source-name image:")), "no image scan started");
});

test("security-sbom: a reclaim whose archive would not fit the free space leaves the batch in place", { skip: NOT_LINUX }, async () => {
  // 28.5 GiB free is under the floor and the 30 GiB batch in current/ is what the pass can reclaim, so has_room passes on free
  // plus the batch. The batch archives to 28 GiB, more than the 27.5 GiB free above the 1 GB reserve: writing it straight to
  // the same filesystem would fill the host to zero. The reclaim's write is bounded by that free space, so it stops, leaves
  // current/ exactly as it was and keeps no partial archive, and the target is a skipped line.
  let data = "";
  const full = await run({ FAKE_FREE_KB: String(28.5 * 1048576), FAKE_DU_KB: String(30 * 1048576), FAKE_ARCHIVE_KB: String(28 * 1048576) }, {
    seed: (d) => { data = d; seedPreviousWithTree(d); },
    scriptEnv: (d) => ({ FAKE_RECLAIM_CHECK: join(d, "modules/security/sbom/current"), FAKE_RECLAIM_KB: String(30 * 1048576) }),
  });
  assert.equal(full.status, 0, full.out);
  assert.equal(full.batchRaw, sentinel, `the batch the reclaim could not archive is left as it was:\n${full.out}`);
  assert.ok(existsSync(join(data, "modules/security/sbom/current/previous.json")), "current/ keeps its tree");
  assert.ok(!existsSync(join(data, "modules/security/sbom/held.tar.gz")), "a partial archive is not left on disk");
  assert.ok(!full.calls.some((c) => c.startsWith("run ")), `nothing could start without the room, and no write filled the disk:\n${full.calls.join("\n")}`);
});

test("security-sbom: a save that fails for a reason more room cannot fix does not reclaim the batch it replaces", { skip: NOT_LINUX }, async () => {
  // Ample room, but the image vanished between the survey and the save (a normal apply): the save fails and is not retried,
  // and the batch in current/ is not moved aside for a retry only more space could help.
  let data = "";
  const vanished = await run({ FAKE_DU_KB: String(2048 * 1024), FAKE_SAVE_ERR_ONCE: "Error response from daemon: No such image: sha256:idx1" }, {
    seed: (d) => { data = d; seedPreviousWithTree(d); },
  });
  assert.equal(vanished.status, 0, vanished.out);
  const firstArchive = vanished.calls.filter((c) => c.startsWith("image save ") && /-o \S*image-0\.tar /.test(c));
  assert.equal(firstArchive.length, 1, `the failed save was not retried:\n${vanished.calls.join("\n")}`);
  assert.ok(!existsSync(join(data, "modules/security/sbom/held.tar.gz")), "the batch it replaces was never set aside");
  assert.ok(vanished.calls.some((c) => c.startsWith("run ") && c.includes("--source-name host ")), "the other targets still scan");
});

test("security-sbom: a pass where every target is skipped keeps the previous batch instead of swapping an error-only one in", { skip: NOT_LINUX }, async () => {
  // No reclaimable batch, so every target is a skipped row: that is not an inventory, and swapping it would retire the
  // last good batch for one that only says the disk was full.
  const skipped = await run({ FAKE_FREE_KB: "25000000" }, { seed: seedPrevious });
  assert.equal(skipped.status, 0, skipped.out);
  assert.match(skipped.out, /no target scanned; keeping the previous batch/);
  assert.equal(skipped.batchRaw, sentinel, "the previous batch is left exactly as it was");
  assert.ok(!skipped.complete, "no complete marker is written for a pass that scanned nothing");
  assert.ok(!skipped.calls.some((c) => c.startsWith("run ")), `nothing was scanned:\n${skipped.calls.join("\n")}`);
});

test("security-sbom: an enumeration the pass cannot trust, a held apply lock or a missing computers.json keeps the previous batch", { skip: NOT_LINUX }, async () => {
  // A daemon that answers `version` but fails `ps`, or fails the inspect of a container that is still running, must not
  // publish a batch with a gap in it.
  const ps = await run({ PS_FAILS: "1" }, { seed: seedPrevious });
  assert.match(ps.out, /could not enumerate containers/);
  const inspect = await run({ INSPECT_FAILS: "c1" }, { seed: seedPrevious });
  assert.match(inspect.out, /docker inspect failed for running container c1/);
  // Without the file the pass can't know the image an idle engineer box would run; a name that is not a reference is
  // refused rather than skipped, so the image it names can't look retired.
  const missing = await run({}, { computers: null, seed: seedPrevious });
  assert.match(missing.out, /config\/computers\.json is missing, unreadable or names an image that is not a tag/);
  const invalid = await run({}, { computers: "a b; rm", seed: seedPrevious });
  assert.match(invalid.out, /names an image that is not a tag/);
  for (const r of [ps, inspect, missing, invalid]) {
    assert.equal(r.status, 0, r.out);
    assert.equal(r.batchRaw, sentinel, "the previous batch is left exactly as it was");
    assert.ok(!r.calls.some((c) => c.startsWith("run ")), `nothing was scanned:\n${r.calls.join("\n")}`);
  }
  const { root, scriptPath } = isolatedCheckout();
  const held = await withApplyLock(root, () => run({}, { scriptPath, seed: seedPrevious }));
  assert.equal(held.status, 0, held.out);
  assert.match(held.out, /an apply holds the apply lock; skipping this pass/);
  assert.equal(held.batchRaw, sentinel);
  assert.ok(!held.calls.some((c) => c.startsWith("run ")));
});

test("security-sbom: the host target scans / with /home and /root excluded, and /usr, /opt, /etc and dpkg still in it", { skip: NOT_LINUX }, async () => {
  const { status, out, calls, targets } = await run();
  assert.equal(status, 0, out);
  const host = syft(calls, "host");
  // The host row publishes the roots its scan left out (the sixth column), so the scanner never reads a finding under one of
  // them as remediated: what syft was not given to look at is coverage, not proof.
  const row = targets.find((t) => t[0] === "host")!;
  assert.deepEqual(JSON.parse(row[5]!), host.excludes, "the row carries the exclude patterns the scan was given");
  assert.match(host.line, /-v \/:\/host:ro .* dir:\/host /, "the root filesystem, read-only");
  // A checkout, task worktree or tool cache in a home belongs to another project's dependency tree, and no apt upgrade
  // or ops/vm/pins.json clears a lockfile in a clone: the host target is only what the operator remediates.
  assert.ok(host.excludes.includes("./home/**"), JSON.stringify(host.excludes));
  assert.ok(host.excludes.includes("./root/**"), JSON.stringify(host.excludes));
  // A cached .deb is not installed, and syft's deb-archive-cataloger would inventory it as one.
  assert.ok(host.excludes.includes("./var/cache/apt/archives/**"), JSON.stringify(host.excludes));
  // Every exclusion is anchored at a top-level path, so none can cover the system package set, which stays scanned.
  assert.deepEqual(host.excludes.filter((p) => !p!.startsWith("./") && p !== "**/node_modules/**"), [], "each excluded path is top-level");
  const top = host.excludes.map((p) => p!.replace(/^\.\//, "").replace(/\/\*\*$/, ""));
  for (const dir of ["usr", "opt", "etc", "var/lib/dpkg"]) {
    assert.ok(!top.some((p) => p === dir || dir.startsWith(`${p}/`) || p.startsWith(`${dir}/`)), `${dir} is outside every exclusion: ${JSON.stringify(host.excludes)}`);
  }
});

test("security-sbom: a container with a matching name but no scanner label is never removed", { skip: NOT_LINUX }, async () => {
  // The name is this pass's own (hash and pid), but a name is not proof of ownership: only a container the scanner
  // labelled aidenhq.oneoff is removed before a run.
  const { status, out, calls } = await run();
  assert.equal(status, 0, out);
  assert.deepEqual(calls.filter((c) => c.startsWith("rm ")), [], `nothing was removed:\n${calls.join("\n")}`);
  const runs = calls.filter((c) => c.startsWith("run "));
  assert.ok(runs.length > 0, calls.join("\n"));
  for (const r of runs) assert.match(r, /--label aidenhq\.oneoff=1/, r);
});

/**
 * A throwaway checkout holding a copy of the script and ops/lib/apply-lock.sh: the lock it takes is this tree's
 * data/apply.lock, never the real checkout's, so a suite run during an apply (or an apply during a suite) can't contend
 * with the host's own lock.
 */
function isolatedCheckout(parent?: string) {
  const root = join(parent ?? mkdtempSync(join(tmpdir(), "security-sbom-checkout-")), "checkout");
  mkdirSync(join(root, "ops/lib"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  copyFileSync(script, join(root, "ops/security-sbom.sh"));
  copyFileSync(join(here, "../../ops/lib/apply-lock.sh"), join(root, "ops/lib/apply-lock.sh"));
  return { root, scriptPath: join(root, "ops/security-sbom.sh") };
}

/** Holds a checkout's data/apply.lock on fd 9, as ops/apply-config.sh does, for the length of `fn`. */
async function withApplyLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  // Blocked on stdin, not `sleep`: the holder must stay alive until the test's script has run.
  const child = spawn("bash", ["-c", "exec 9>>data/apply.lock; flock -n 9 || { echo busy >&2; exit 3; }; echo locked; read -r _"], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d) => { if (String(d).includes("locked")) resolve(); });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`the lock holder exited (${code}) before taking the lock`)));
  });
  try {
    return await fn();
  } finally {
    child.kill("SIGKILL");
  }
}

test("security-sbom: an app checkout that is a symlink to another tree is a line naming where it resolved, and is not scanned", { skip: NOT_LINUX }, async () => {
  // Docker resolves symlinks in a bind source, so a link into the product tree scanned that tree while the rows still
  // named the app: every finding read as the app's. The scan root must be the app's own checkout, and one that resolves
  // elsewhere is a line naming both paths rather than a scan of whatever the link points at.
  const { root, scriptPath } = isolatedCheckout();
  const elsewhere = join(root, "shared/product-checkout");
  const platform = join(root, "data/apps/.platform");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "package-lock.json"), "{}\n");
  mkdirSync(join(platform, "roadmap-keeper"), { recursive: true });
  symlinkSync(elsewhere, join(platform, "roadmap-keeper/src"));
  const { status, out, targets, calls } = await run({}, { scriptPath });
  assert.equal(status, 0, out);
  const line = targets.find((t) => t[0] === "app:roadmap-keeper");
  assert.ok(line, `no line for the linked app checkout:\n${rows(targets)}`);
  assert.equal(line[1], "-", "the linked checkout was not scanned");
  assert.ok(line[2]!.includes(elsewhere), `the line names what the link resolved to: ${line[2]}`);
  assert.ok(line[2]!.includes(join(platform, "roadmap-keeper/src")), `and the path it should have been: ${line[2]}`);
  assert.ok(!calls.some((c) => c.startsWith("run ") && c.includes("--source-name app:roadmap-keeper")), `a symlinked checkout was handed to syft:\n${calls.join("\n")}`);
});

test("security-sbom: an ordinary app checkout is scanned and its row carries the checkout's HEAD", { skip: NOT_LINUX }, async () => {
  // An app's own checkout still scans, and its row names the tree those rows came from the way repo: targets do, so a
  // batch says which app commit it read.
  const { root, scriptPath } = isolatedCheckout();
  const src = join(root, "data/apps/.platform/roadmap-keeper/src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "package-lock.json"), "{}\n");
  execFileSync("git", ["-C", src, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", src, "add", "-A"]);
  execFileSync("git", ["-C", src, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "app tree"]);
  const head = execFileSync("git", ["-C", src, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const { status, out, targets, calls } = await run({}, { scriptPath });
  assert.equal(status, 0, out);
  const line = targets.find((t) => t[0] === "app:roadmap-keeper");
  assert.ok(line, `no row for the app checkout:\n${rows(targets)}`);
  assert.notEqual(line[1], "-", `the checkout reached syft: ${line[2]}`);
  assert.equal(line[3], head, "the row names the checkout's HEAD");
  assert.match(syft(calls, "app:roadmap-keeper").line, new RegExp(`-v ${src}:/src:ro`), "scanned from the app's own checkout");
});

describe.concurrent("security-sbom", () => {
  // Bun ignores the options node:test takes, so a `{ skip }` option becomes `.skip`.
  for (const [name, a, b] of tests) {
    const fn = b ?? a;
    (b && a?.skip ? nodeTest.skip : nodeTest)(name, fn);
  }
});
