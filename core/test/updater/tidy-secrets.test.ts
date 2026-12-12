// The move off the old encrypted vault folder, once a release keeps its secrets in the database: the order of the host steps (on a
// recording exec), never deleting the old vault before the release runs again on the files the database vault writes.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dockerHost, type Exec, type Paths } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

function world(o: {
  table?: boolean;
  provisionFails?: boolean;
  pruneFails?: boolean;
  unmounted?: boolean;
  legacy?: boolean;
  otherLegacy?: boolean;
  legacyCipher?: boolean;
  legacyConfig?: boolean;
  legacyVault?: boolean;
  trailingExec?: boolean;
  trailingSlash?: boolean;
  quoted?: boolean;
  viewAlias?: boolean;
  noView?: boolean;
  noUnit?: boolean;
  noCipher?: boolean;
  loaded?: readonly string[];
  notFound?: readonly string[];
  failedUnits?: readonly string[];
  cipherOnly?: boolean;
  mountChecks?: number;
  failed?: boolean;
  startFails?: boolean;
  mountedCipher?: "core" | "legacy";
  parentMount?: boolean;
  execSpecifier?: boolean;
  execVariable?: boolean;
  envFile?: boolean;
  vaultFiles?: Record<string, string>;
  startAlwaysFails?: boolean;
} = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "tidy-"));
  const paths: Paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const etc = join(tmp, "etc");
  const home = join(tmp, "root");
  for (const d of [paths.opt, paths.secrets, join(etc, "systemd/system/docker.service.d"), join(etc, "credstore.encrypted"), home]) mkdirSync(d, { recursive: true });
  const legacyCipher = join(home, ".local/share/aidenhq/vault.enc");
  const cipher = o.legacyCipher ? legacyCipher : join(paths.data, "vault.enc");
  if (!o.noCipher) {
    mkdirSync(cipher, { recursive: true });
    writeFileSync(join(cipher, "gocryptfs.conf"), "x");
  }
  const decoy = join(paths.data, "decoy.enc");
  const envFile = join(tmp, "vault.env");
  if (o.envFile) {
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, "gocryptfs.conf"), "x");
    writeFileSync(envFile, `AIDENHQ_CIPHER=${cipher}\nAIDENHQ_VIEW=${paths.secrets}\n`);
  }
  if (o.legacyVault) {
    mkdirSync(legacyCipher, { recursive: true });
    writeFileSync(join(legacyCipher, "gocryptfs.conf"), "x");
  }
  writeFileSync(join(paths.opt, "manifest.json"), JSON.stringify(manifest({ images: { ...manifest().images, gate: `ghcr.io/aiden-hq/gate@sha256:${"9".repeat(64)}` } })));
  writeFileSync(join(paths.data, "master.key"), "k");
  const files = {
    unit: join(etc, "systemd/system/aidenhq-core-vault.service"),
    dropIn: join(etc, "systemd/system/docker.service.d/aidenhq-core-vault.conf"),
    sealed: join(etc, "credstore.encrypted/aidenhq-core-vault"),
    recovery: join(home, "aidenhq-core-vault-recovery.txt"),
    legacyUnit: join(etc, "systemd/system/aidenhq-vault.service"),
    legacyDropIn: join(etc, "systemd/system/docker.service.d/aidenhq-vault.conf"),
    legacyConfig: join(etc, "gocryptfs.conf"),
  };
  const alias = join(tmp, "secrets-alias");
  if (o.viewAlias) symlinkSync(paths.secrets, alias);
  const viewToken = o.viewAlias ? alias : o.trailingSlash ? `${paths.secrets}/` : paths.secrets;
  const quote = (text: string) => (o.quoted ? `"${text}"` : text);
  if (!o.noUnit) writeFileSync(files.unit, o.envFile
    ? `[Service]\nEnvironment=AIDENHQ_CIPHER=${decoy} AIDENHQ_VIEW=${paths.secrets}\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/gocryptfs \${AIDENHQ_CIPHER} \${AIDENHQ_VIEW}\n`
    : o.execSpecifier
    ? `[Service]\nExecStart=/usr/bin/gocryptfs ${paths.data}/vault.enc %h/../data/secrets\n`
    : o.execVariable
      ? `[Service]\nEnvironment=AIDENHQ_CIPHER=${paths.data}/vault.enc AIDENHQ_VIEW=${paths.secrets}\nExecStart=/usr/bin/gocryptfs \${AIDENHQ_CIPHER} \${AIDENHQ_VIEW}\n`
      : o.trailingExec
        ? "[Service]\nExecStart=/usr/bin/gocryptfs \\"
    : o.noView
      ? "[Service]\nExecStart=/usr/bin/gocryptfs --help\n"
      : o.cipherOnly
        ? `[Service]\nExecStart=/usr/bin/gocryptfs ${quote(`${paths.data}/vault.enc`)} ${quote(join(tmp, "elsewhere"))}\n`
        : `[Service]\nExecStart=/usr/bin/gocryptfs ${quote(`${paths.data}/vault.enc`)} ${quote(viewToken)}\n`);
  for (const f of [files.dropIn, files.sealed, files.recovery]) writeFileSync(f, "x");
  if (o.legacy || o.otherLegacy || o.legacyCipher || o.legacyConfig) {
    const view = o.otherLegacy ? join(home, ".config/aidenhq") : paths.secrets;
    mkdirSync(view, { recursive: true });
    if (o.legacyConfig) writeFileSync(files.legacyConfig, "x");
    writeFileSync(files.legacyUnit, o.legacyConfig
      ? `[Service]\nExecStart=/usr/bin/gocryptfs -config ${files.legacyConfig} ${view}\n`
      : `[Service]\nExecStart=/usr/bin/gocryptfs ${join(home, ".local/share/aidenhq/vault.enc")} ${view}\n`);
    writeFileSync(files.legacyDropIn, "x");
  }
  const units = o.legacy || o.legacyCipher || o.legacyConfig ? ["aidenhq-core-vault.service", "aidenhq-vault.service"] : ["aidenhq-core-vault.service"];
  let mounted = !o.unmounted;
  const active = new Set<string>(o.unmounted ? [] : ["aidenhq-core-vault.service"]);
  if (!o.unmounted && (o.legacy || o.otherLegacy || o.legacyCipher || o.legacyConfig)) active.add("aidenhq-vault.service");
  const failed = new Set<string>([...(o.failed ? ["aidenhq-core-vault.service"] : []), ...(o.failedUnits ?? [])]);
  const loaded = new Set<string>(o.loaded ?? []);
  const notFound = new Set<string>(o.notFound ?? []);
  if (o.failed) active.delete("aidenhq-core-vault.service");
  let pendingUnmount = -1;
  let startFails = o.startFails ? 1 : 0;
  let clock = 0;
  const sleeps: number[] = [];
  const log: string[] = [];
  const exec: Exec = async (argv) => {
    const line = argv.join(" ");
    if (argv[0] === "systemctl" && argv[1] === "show") {
      if (argv.includes("LoadState")) {
        const name = argv.at(-1) ?? "";
        const state = notFound.has(name) ? "not-found" : loaded.has(name) || existsSync(join(etc, "systemd/system", name)) ? "loaded" : "not-loaded";
        return { code: 0, out: `${state}\n`, err: "" };
      }
      if (argv.includes("ActiveState")) {
        const name = argv.at(-1) ?? "";
        return { code: 0, out: `${failed.has(name) ? "failed" : active.has(name) ? "active" : "inactive"}\n`, err: "" };
      }
      if (argv.includes("Environment")) return { code: 0, out: `AIDENHQ_CIPHER=${o.envFile ? decoy : cipher} AIDENHQ_VIEW=${paths.secrets}`, err: "" };
      if (argv.includes("EnvironmentFiles")) return { code: 0, out: o.envFile ? `${envFile} (ignore_errors=no)` : "", err: "" };
      if (!o.execSpecifier && !o.execVariable && !o.envFile) return { code: 1, out: "", err: `Unit ${argv.at(-1) ?? ""} not found` };
      const argvText = o.execVariable || o.envFile ? "/usr/bin/gocryptfs ${AIDENHQ_CIPHER} ${AIDENHQ_VIEW}" : `/usr/bin/gocryptfs ${cipher} ${paths.secrets}`;
      return { code: 0, out: `{ path=/usr/bin/gocryptfs ; argv[]=${argvText} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`, err: "" };
    }
    if (argv[0] === "findmnt") {
      if (!mounted) return { code: 1, out: "", err: "" };
      const source = o.mountedCipher === "legacy" ? legacyCipher : cipher;
      return { code: 0, out: JSON.stringify({ filesystems: [{ target: o.parentMount ? dirname(paths.secrets) : paths.secrets, fstype: "fuse.gocryptfs", source }] }), err: "" };
    }
    if (argv[0] === "fuser") return { code: 0, out: "4242\n", err: "" };
    const step = line.includes(" provision ")
      ? `provision${line.includes("--prune") ? " --prune" : ""}${!line.includes("--prune") && existsSync(join(paths.secrets, "delivered")) ? " extra=delivered" : ""}`
      : line.includes("to_regclass") ? "table?" : line.startsWith("mountpoint") ? "mounted?" : line.replace(/^docker compose -p \S+ -f \S+ /, "compose ");
    log.push(`${step}${step === "compose up -d --remove-orphans" ? ` vault.enc=${existsSync(join(paths.data, "vault.enc"))}` : ""}`);
    if (step === "table?") return { code: 0, out: o.table === false ? "f\n" : "t\n", err: "" };
    if (step === "mounted?") {
      if (pendingUnmount > 0) {
        pendingUnmount--;
        return { code: 0, out: "", err: "" };
      }
      if (pendingUnmount === 0) {
        pendingUnmount = -1;
        mounted = false;
        return { code: 1, out: "", err: "" };
      }
      return { code: mounted ? 0 : 1, out: "", err: "" };
    }
    if (step.startsWith("provision") && o.provisionFails) return { code: 1, out: "", err: "secret x does not decrypt under this master key" };
    if (step === "provision --prune" && o.pruneFails) return { code: 1, out: "", err: "the database went away" };
    if (argv[0] === "systemctl" && argv[1] === "is-active" && argv.includes("--quiet")) {
      const name = argv[argv.length - 1] ?? "";
      return { code: active.has(name) ? 0 : 1, out: "", err: "" };
    }
    if (argv[0] === "systemctl" && argv[1] === "is-active") {
      const names = argv.slice(2);
      return { code: names.some((n) => active.has(n)) ? 0 : 3, out: names.map((n) => (active.has(n) ? "active" : failed.has(n) ? "failed" : "inactive")).join("\n"), err: "" };
    }
    if (argv[0] === "systemctl" && argv[1] === "reset-failed") {
      for (const name of argv.slice(2)) failed.delete(name);
      return { code: 0, out: "", err: "" };
    }
    if (argv[0] === "systemctl" && argv[1] === "enable") {
      if (o.startAlwaysFails || startFails > 0) {
        if (startFails > 0) startFails--;
        for (const name of argv.slice(3)) failed.add(name);
        return { code: 1, out: "", err: "gocryptfs: mountpoint is not empty" };
      }
      for (const name of argv.slice(3)) {
        active.add(name);
        failed.delete(name);
      }
      for (const [rel, text] of Object.entries(o.vaultFiles ?? {})) {
        const at = join(paths.secrets, rel);
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
      mounted = true;
      return { code: 0, out: "", err: "" };
    }
    if (step === "compose config --services") return { code: 0, out: "postgres\nkernel\ngate\n", err: "" };
    if (argv[0] === "systemctl" && argv[1] === "disable") {
      log.push(`  drop-in=${existsSync(files.dropIn)} legacy-drop-in=${existsSync(files.legacyDropIn)}`);
      for (const name of argv.slice(3)) active.delete(name);
      if (pendingUnmount < 0) pendingUnmount = o.mountChecks ?? 0;
      return { code: 0, out: "", err: "" };
    }
    return { code: 0, out: "", err: "" };
  };
  const host = dockerHost({ packages: async () => undefined, paths, exec, etc, home, apparmorDir: null, now: () => clock, sleep: async (ms) => void (sleeps.push(ms), clock += ms), state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), selfReplace: async () => undefined, drain: async () => undefined, busy: async () => 0 });
  return { host, log, files, paths, home, units, sleeps, failed, active, cutover: () => JSON.parse(readFileSync(join(paths.opt, "secrets-cutover.json"), "utf8")) as { state: string; detail: string }, gone: () => { // as: the test wrote this state file
    const all: Record<string, string> = { unit: files.unit, dropIn: files.dropIn, sealed: files.sealed, recovery: files.recovery, ...(o.legacy || o.otherLegacy || o.legacyCipher || o.legacyConfig ? { legacyUnit: files.legacyUnit, legacyDropIn: files.legacyDropIn } : {}), "vault.enc": join(paths.data, "vault.enc") };
    return Object.fromEntries(Object.entries(all).map(([k, f]) => [k, !existsSync(f)]));
  } };
}

test("the old vault goes only after the release runs again on the database vault's files", async () => {
  const w = world();
  const backup = async () => void w.log.push("backup");
  const line = await w.host.tidySecrets(backup);
  expect(line).toContain("removed");
  expect(w.cutover()).toMatchObject({ state: "complete" });
  expect(w.cutover().detail).toContain("removed");
  // Every path reports: the line names the unit, the ciphertext it served and what happened to them.
  expect(line).toMatch(/aidenhq-core-vault\.service from .*vault\.enc/);
  expect(w.log.filter((l) => !["mounted?", "table?"].includes(l))).toEqual([
    // Everything of the old vault taken in while it is still mounted (no prune), then every service but Postgres stopped.
    "provision",
    // A dump holding the secrets replaces the one made before the table, while the old vault is still there.
    "backup",
    "compose config --services",
    // The launcher's apps and computers keep running: none mounts a file of the vault. Each stop's containers are listed first,
    // for their stop times.
    "compose ps -q kernel",
    "compose stop kernel",
    "compose ps -q gate",
    "compose stop gate",
    "systemctl daemon-reload",
    "systemctl is-active --quiet aidenhq-core-vault.service",
    "systemctl disable --now aidenhq-core-vault.service",
    "  drop-in=false legacy-drop-in=false",
    // The plain folder, its files written by the vault (now pruned), the release up again, and only then the old vault deleted.
    "provision --prune",
    "compose up -d --remove-orphans vault.enc=true",
    "compose ps -q kernel",
    expect.stringContaining("docker network ls"),
    "systemctl daemon-reload",
    "systemctl reset-failed aidenhq-core-vault.service",
  ]);
  expect(w.gone()).toEqual({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
  // A later settle finds no unit: it records that nothing is left and still resets any loaded vault name.
  w.log.length = 0;
  expect(await w.host.tidySecrets(backup)).toBeNull();
  expect(w.log).toEqual([]);
  expect(w.cutover().state).toBe("complete");
  expect(w.cutover().detail).toContain("no old vault is left");
  // An empty marker from an older updater does not name what it dumped: the vault left behind is opened and taken in again before
  // it goes, since the parser that wrote the marker may not have recognized it (a view spelled with a trailing slash).
  const oldMarker = world({ unmounted: true });
  writeFileSync(join(oldMarker.paths.opt, "secrets-moved.dumped"), "");
  expect(await oldMarker.host.tidySecrets(async () => void oldMarker.log.push("backup"))).toContain("removed");
  expect(oldMarker.log).toContain("systemctl enable --now aidenhq-core-vault.service");
  expect(oldMarker.log).toContain("backup");
  expect(oldMarker.log.indexOf("systemctl enable --now aidenhq-core-vault.service")).toBeLessThan(oldMarker.log.indexOf("backup"));
  // Its Docker requirement is removed even though the view was already unmounted at the start.
  expect(oldMarker.gone().dropIn).toBe(true);
  expect(existsSync(join(oldMarker.paths.opt, "secrets-moved.dumped"))).toBe(false);
  // A vault unmounted before this cutover opened it, with no marker: it is mounted and taken in before the dump, so nothing it
  // alone holds is deleted unseen.
  const bare = world({ unmounted: true });
  expect(await bare.host.tidySecrets(async () => void bare.log.push("backup"))).toContain("removed");
  expect(bare.log).toContain("backup");
  const started = bare.log.indexOf("systemctl enable --now aidenhq-core-vault.service");
  expect(started).toBeGreaterThan(-1);
  expect(started).toBeLessThan(bare.log.indexOf("backup"));
  expect(bare.gone().dropIn).toBe(true);
});

test("a matched cutover still records running and completes unchanged", async () => {
  const w = world();
  let during: string | undefined;
  const line = await w.host.tidySecrets(async () => void (during = w.cutover().state));
  expect(during).toBe("running");
  expect(line).toContain("removed");
  expect(w.log).toContain("systemctl disable --now aidenhq-core-vault.service");
  expect(w.cutover()).toMatchObject({ state: "complete" });
  expect(w.gone()).toEqual({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
});

test("every run leaves a terminal cutover state, never none", async () => {
  for (const w of [world(), world({ noUnit: true, noCipher: true })]) {
    await w.host.tidySecrets(async () => undefined);
    expect(w.cutover().state).toBe("complete");
  }
  for (const w of [world({ table: false }), world({ noUnit: true }), world({ provisionFails: true })]) {
    await expect(w.host.tidySecrets(async () => undefined)).rejects.toThrow();
    expect(w.cutover().state).toBe("failed");
  }
});

test("a vault that cannot be opened, or a release without the table, leaves everything as it was", async () => {
  const none = async () => undefined;
  const bad = world({ provisionFails: true });
  // Never tried: the update waits for the start (or the installer) to try it.
  expect(bad.host.secretsUnmoved()).toBe("it has not been tried yet");
  await expect(bad.host.tidySecrets(none)).rejects.toThrow("does not decrypt");
  // The failure holds every onward update, with its reason.
  expect(bad.host.secretsUnmoved()).toContain("does not decrypt");
  expect(bad.log.some((l) => l.startsWith("compose stop") || l.startsWith("systemctl"))).toBe(false);
  expect(Object.values(bad.gone()).every((g) => !g)).toBe(true);
  // The release has no secrets table, so the vault cannot be taken in: that is said, never silently skipped.
  const old = world({ table: false });
  await expect(old.host.tidySecrets(none)).rejects.toThrow(/core\.secrets table.*aidenhq-core-vault\.service.*ExecStart/);
  expect(Object.values(old.gone()).every((g) => !g)).toBe(true);
  expect(old.log.some((l) => l.startsWith("compose stop") || l.startsWith("systemctl"))).toBe(false);
  // Files that cannot be written once the old vault is gone: it is mounted again and everything starts on it, nothing removed.
  const half = world({ pruneFails: true });
  await expect(half.host.tidySecrets(none)).rejects.toThrow("the database went away");
  expect(half.log.slice(-6)).toEqual(["systemctl reset-failed aidenhq-core-vault.service", "mounted?", "systemctl enable --now aidenhq-core-vault.service", "systemctl daemon-reload", "mounted?", "compose up -d"]);
  // Nothing removed, Docker's vault drop-in included: that one goes back with the old vault.
  expect(Object.values(half.gone()).filter((g) => g)).toEqual([]);
  expect(existsSync(half.files.dropIn)).toBe(true);
  // A dump that fails (a full disk) stops it before anything is stopped or removed.
  const full = world();
  await expect(full.host.tidySecrets(async () => Promise.reject(new Error("no space left")))).rejects.toThrow("no space left");
  expect(full.log.some((l) => l.startsWith("compose stop") || l.startsWith("systemctl"))).toBe(false);
  expect(Object.values(full.gone()).every((g) => !g)).toBe(true);
});

test("an unmount that settles after the stop is polled for before the plain folder is made", async () => {
  const w = world({ mountChecks: 1 });
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
  expect(w.host.secretsUnmoved()).toBeNull();
  const stop = w.log.indexOf("systemctl disable --now aidenhq-core-vault.service");
  expect(stop).toBeGreaterThan(-1);
  // The first check after the stop still sees the view; the poll sees it gone on the next attempt.
  expect(w.log.slice(stop).filter((l) => l === "mounted?").length).toBeGreaterThanOrEqual(2);
  expect(w.sleeps).toContain(200);
  expect(w.gone()).toMatchObject({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
});

test("a failed unit is reset before the rollback start, and the start is retried once the view is clear", async () => {
  const w = world({ pruneFails: true, failed: true, startFails: true });
  await expect(w.host.tidySecrets(async () => undefined)).rejects.toThrow("the database went away");
  const reset = w.log.indexOf("systemctl reset-failed aidenhq-core-vault.service");
  const firstStart = w.log.indexOf("systemctl enable --now aidenhq-core-vault.service");
  const retried = w.log.lastIndexOf("systemctl enable --now aidenhq-core-vault.service");
  expect(reset).toBeGreaterThan(-1);
  expect(reset).toBeLessThan(firstStart);
  expect(retried).toBeGreaterThan(firstStart);
  // gocryptfs refused the first start on the still-mounted view; the retry is after the poll saw it clear.
  expect(w.log.slice(firstStart, retried)).toContain("mounted?");
  expect(w.failed.size).toBe(0);
  expect(w.active.has("aidenhq-core-vault.service")).toBe(true);
  expect(Object.values(w.gone()).every((g) => !g)).toBe(true);
  expect(existsSync(w.files.dropIn)).toBe(true);
  expect(w.log.slice(-1)).toEqual(["compose up -d"]);
});

test("both vault unit names are stopped when the legacy name still exists", async () => {
  const w = world({ legacy: true });
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
  for (const name of ["aidenhq-core-vault.service", "aidenhq-vault.service"]) {
    expect(w.log).toContain(`systemctl disable --now ${name}`);
    expect(w.log).toContain(`systemctl reset-failed ${name}`);
  }
  // Both units held this view (an earlier core used the legacy name): both go with their Docker requirements.
  expect(w.gone()).toMatchObject({ unit: true, dropIn: true, legacyDropIn: true, legacyUnit: true, sealed: true, recovery: true, "vault.enc": true });
});

test("an unmounted vault under the legacy name is imported from its own ciphertext before it is removed", async () => {
  const w = world({ legacy: true, legacyCipher: true, unmounted: true });
  expect(await w.host.tidySecrets(async () => void w.log.push("backup"))).toContain("removed");
  // Its ciphertext is not at paths.data/vault.enc: the unit that names it is started and provision takes its files into the
  // database before the dump, so cleanup never deletes the only copy of a secret that never reached the database.
  const started = w.log.indexOf("systemctl enable --now aidenhq-vault.service");
  expect(started).toBeGreaterThan(-1);
  expect(started).toBeLessThan(w.log.indexOf("provision"));
  expect(w.log.indexOf("provision")).toBeLessThan(w.log.indexOf("backup"));
  expect(w.log).not.toContain("systemctl enable --now aidenhq-core-vault.service");
  expect(w.gone()).toMatchObject({ unit: true, legacyUnit: true, sealed: true, recovery: true });
  expect(existsSync(join(w.home, ".local/share/aidenhq/vault.enc"))).toBe(false);
});

test("two vaults that both serve this view are left alone for a person to reconcile", async () => {
  const w = world({ legacy: true, unmounted: true });
  mkdirSync(join(w.home, ".local/share/aidenhq/vault.enc"), { recursive: true });
  writeFileSync(join(w.home, ".local/share/aidenhq/vault.enc", "gocryptfs.conf"), "x");
  await expect(w.host.tidySecrets(async () => undefined)).rejects.toThrow("more than one vault serves");
  expect(Object.values(w.gone()).every((g) => !g)).toBe(true);
});

test("a legacy installer unit on another view is left alone", async () => {
  const w = world({ otherLegacy: true });
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
  // It mounts the legacy install's own folder, where archived local modules keep their secrets.
  expect(w.log).not.toContain("systemctl disable --now aidenhq-vault.service");
  expect(w.log).not.toContain("systemctl reset-failed aidenhq-vault.service");
  expect(existsSync(w.files.legacyUnit)).toBe(true);
  expect(existsSync(w.files.legacyDropIn)).toBe(true);
  expect(w.gone()).toMatchObject({ unit: true, dropIn: true, legacyUnit: false, legacyDropIn: false, sealed: true, recovery: true, "vault.enc": true });
});

test("the final cleanup leaves a path one unit's ExecStart names as an option", async () => {
  const w = world({ legacyConfig: true });
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
  // `-config` names the vault's config file, not a ciphertext folder: only a folder holding `gocryptfs.conf` is a vault to delete.
  expect(existsSync(w.files.legacyConfig)).toBe(true);
  expect(existsSync(join(w.paths.data, "vault.enc"))).toBe(false);
});

test("a unit whose ExecStart continues past the file's last line raises with its text", async () => {
  const w = world({ trailingExec: true });
  await expect(w.host.tidySecrets(async () => undefined)).rejects.toThrow(/aidenhq-core-vault\.service.*ExecStart/);
  expect(Object.values(w.gone()).every((g) => !g)).toBe(true);
});

test("a view written with a trailing slash or through a symlink still matches its unit", async () => {
  for (const options of [{ trailingSlash: true, quoted: true }, { viewAlias: true, quoted: true }]) {
    const w = world(options);
    expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
    expect(w.gone()).toMatchObject({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
  }
});

test("a core unit that names no vault view raises instead of doing nothing", async () => {
  const w = world({ noView: true });
  await expect(w.host.tidySecrets(async () => undefined)).rejects.toThrow(/aidenhq-core-vault\.service.*ExecStart.*--help/);
  expect(Object.values(w.gone()).every((g) => !g)).toBe(true);
});

test("with two vaults, the cipher mounted at the view is chosen and the other is left", async () => {
  const w = world({ legacy: true, legacyVault: true, mountedCipher: "legacy" });
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
  const chosen = join(w.home, ".local/share/aidenhq/vault.enc");
  const left = join(w.paths.data, "vault.enc");
  // The legacy unit serves the mounted cipher; the core unit and its ciphertext stay for their own view, but stop so it cannot
  // remount the view while the selected vault is unmounted, and no longer hold Docker to a unit that can never mount again.
  expect(w.log).toContain("systemctl disable --now aidenhq-vault.service");
  expect(w.log).toContain("systemctl disable --now aidenhq-core-vault.service");
  expect(w.active.has("aidenhq-core-vault.service")).toBe(false);
  expect(existsSync(w.files.legacyUnit)).toBe(false);
  expect(existsSync(chosen)).toBe(false);
  expect(existsSync(w.files.unit)).toBe(true);
  expect(existsSync(w.files.dropIn)).toBe(false);
  expect(existsSync(left)).toBe(true);
  // The marker names the dumped ciphertext, so a later start cannot read the other vault as already taken in.
  expect(existsSync(join(w.paths.opt, "secrets-moved.dumped"))).toBe(true);

  // A run cut short after the selected unit went resumes on the other unit: its vault is not in the dump, so it stays whole.
  const again = await w.host.tidySecrets(async () => undefined);
  expect(again).toContain("left");
  expect(again).toMatch(/aidenhq-core-vault\.service.*vault\.enc/);
  expect(existsSync(w.files.unit)).toBe(true);
  expect(existsSync(join(left, "gocryptfs.conf"))).toBe(true);
  expect(existsSync(join(w.paths.opt, "secrets-moved.dumped"))).toBe(true);
});

test("a two-vault cutover cut short after the unmount resumes on the vault its marker holds", async () => {
  const w = world({ legacy: true, legacyVault: true, unmounted: true });
  const legacyCipher = join(w.home, ".local/share/aidenhq/vault.enc");
  const coreCipher = join(w.paths.data, "vault.enc");
  // The first run backed up the legacy vault and was interrupted after its unmount, before its unit and folder went.
  writeFileSync(join(w.paths.opt, "secrets-moved.dumped"), `${JSON.stringify({ ciphers: [legacyCipher] })}\n`);
  const line = await w.host.tidySecrets(async () => void w.log.push("backup"));
  // Both ciphertext folders were still there on restart: the dump's vault goes, the other stays whole.
  expect(line).toMatch(/removed 1 vault unit \(aidenhq-vault\.service from .*vault\.enc\)/);
  expect(line).toMatch(/left aidenhq-core-vault\.service/);
  expect(existsSync(legacyCipher)).toBe(false);
  expect(existsSync(join(coreCipher, "gocryptfs.conf"))).toBe(true);
  expect(existsSync(w.files.legacyUnit)).toBe(false);
  expect(existsSync(w.files.unit)).toBe(true);
  // The services the interrupted run stopped come back up, and the marker's dump is not made again.
  expect(w.log).toContain("compose up -d --remove-orphans vault.enc=true");
  expect(w.log).not.toContain("backup");
});

test("a view mounted from a cipher no unit names is refused with its holder", async () => {
  const w = world({ mountedCipher: "legacy" });
  await expect(w.host.tidySecrets(async () => undefined)).rejects.toThrow(/mounted from .*vault\.enc.*open handles: 4242/);
  expect(Object.values(w.gone()).every((g) => !g)).toBe(true);
});

test("a parent mount at the view's path is not mistaken for its holder", async () => {
  const w = world({ parentMount: true });
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
});

test("an unmount that never settles names the holder in its timeout error", async () => {
  const w = world({ mountChecks: 1000 });
  const error = await w.host.tidySecrets(async () => undefined).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain("still mounted");
  expect(message).toContain("aidenhq-core-vault.service");
  expect(message).toContain("vault.enc");
  expect(message).toContain("4242");
});

test("a unit that names the mounted cipher is the holder, whatever it wrote for the view", async () => {
  const w = world({ cipherOnly: true });
  const line = await w.host.tidySecrets(async () => undefined);
  expect(line).toMatch(/removed 1 vault unit \(aidenhq-core-vault\.service from .*vault\.enc\)/);
  expect(w.log).toContain("systemctl disable --now aidenhq-core-vault.service");
  expect(w.gone()).toEqual({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
});

test("a vault left with no unit that serves it is reported, never silently done", async () => {
  // The unit is gone but the core's ciphertext folder still holds a vault: there is nothing here that could take it in, so it is named.
  const w = world({ noUnit: true });
  await expect(w.host.tidySecrets(async () => undefined)).rejects.toThrow(/an old vault is still at .*vault\.enc.*aidenhq-core-vault\.service \(absent\)/);
  expect(existsSync(join(w.paths.data, "vault.enc", "gocryptfs.conf"))).toBe(true);
  expect(w.log.some((l) => l.startsWith("compose stop") || l.startsWith("systemctl"))).toBe(false);
  // The same for the legacy folder, which no unit names: its secrets are not in the database either.
  const legacy = world({ noUnit: true, legacyVault: true });
  await expect(legacy.host.tidySecrets(async () => undefined)).rejects.toThrow(/\.local\/share\/aidenhq\/vault\.enc/);
  expect(existsSync(join(legacy.home, ".local/share/aidenhq/vault.enc", "gocryptfs.conf"))).toBe(true);
});

test("a loaded failed vault unit whose file is gone is reset and recorded", async () => {
  const loaded = ["aidenhq-core-vault.service", "aidenhq-vault.service"] as const;
  const w = world({ noUnit: true, noCipher: true, loaded, failedUnits: loaded });
  expect(await w.host.tidySecrets(async () => undefined)).toBeNull();
  expect(w.log.filter((l) => l.startsWith("systemctl reset-failed"))).toEqual([
    "systemctl reset-failed aidenhq-core-vault.service",
    "systemctl reset-failed aidenhq-vault.service",
  ]);
  expect(w.failed.size).toBe(0);
  expect(w.cutover()).toMatchObject({ state: "complete" });
  expect(w.cutover().detail).toContain("aidenhq-core-vault.service");
  expect(w.cutover().detail).toContain("aidenhq-vault.service");
  expect(w.log.some((l) => l.startsWith("compose stop"))).toBe(false);
});

test("a failed vault unit systemd no longer lists as loaded is still reset", async () => {
  const units = ["aidenhq-core-vault.service", "aidenhq-vault.service"] as const;
  const w = world({ noUnit: true, noCipher: true, notFound: units, failedUnits: units });
  expect(await w.host.tidySecrets(async () => undefined)).toBeNull();
  expect(w.log.filter((l) => l.startsWith("systemctl reset-failed"))).toEqual([
    "systemctl reset-failed aidenhq-core-vault.service",
    "systemctl reset-failed aidenhq-vault.service",
  ]);
  expect(w.failed.size).toBe(0);
  expect(w.cutover()).toMatchObject({ state: "complete" });
});

test("a not-found vault unit that never failed is not reset or reported as reset", async () => {
  const units = ["aidenhq-core-vault.service", "aidenhq-vault.service"] as const;
  const w = world({ noUnit: true, noCipher: true, notFound: units });
  expect(await w.host.tidySecrets(async () => undefined)).toBeNull();
  expect(w.log.filter((l) => l.startsWith("systemctl reset-failed"))).toEqual([]);
  expect(w.cutover()).toMatchObject({ state: "complete" });
  expect(w.cutover().detail).not.toContain("reset the failed state");
  expect(w.cutover().detail).toContain("no old vault is left");
});

test("a unit whose ExecStart uses a systemd specifier or a variable is matched by its effective command line", async () => {
  for (const options of [{ execSpecifier: true }, { execVariable: true }]) {
    const w = world(options);
    const line = await w.host.tidySecrets(async () => undefined);
    expect(line).toContain("removed");
    expect(w.gone()).toEqual({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
    expect(w.cutover()).toMatchObject({ state: "complete" });
    expect(w.cutover().detail).toContain("removed");
  }
});

test("a plain non-empty view is moved aside so the old vault mounts, then rebuilt from the database", async () => {
  const w = world({ unmounted: true, failed: true });
  writeFileSync(join(w.paths.secrets, "delivered"), "x");
  const line = await w.host.tidySecrets(async () => void w.log.push("backup"));
  expect(line).toContain("removed");
  const started = w.log.indexOf("systemctl enable --now aidenhq-core-vault.service");
  expect(started).toBeGreaterThan(-1);
  // The file that had no database row was put into the mounted vault before provision opened it.
  const provisioned = w.log.indexOf("provision extra=delivered");
  const rebuilt = w.log.indexOf("provision --prune");
  expect(provisioned).toBeGreaterThan(started);
  expect(rebuilt).toBeGreaterThan(provisioned);
  expect(w.gone()).toEqual({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
  expect(w.cutover()).toMatchObject({ state: "complete" });
  expect(readdirSync(dirname(w.paths.secrets)).filter((f) => f.startsWith("secrets.plain"))).toEqual([]);
});

test("a vault that cannot mount over a plain view is reset and its exact reason is reported", async () => {
  const w = world({ unmounted: true, failed: true, startAlwaysFails: true });
  writeFileSync(join(w.paths.secrets, "delivered"), "x");
  const error = await w.host.tidySecrets(async () => undefined).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain("could not mount");
  expect(String(error)).toContain("mountpoint is not empty");
  // The unit is no longer failed, and the plain folder is back because the vault never took the view.
  expect(w.failed.size).toBe(0);
  expect(existsSync(join(w.paths.secrets, "delivered"))).toBe(true);
  expect(w.cutover().state).toBe("failed");
  expect(w.cutover().detail).toContain("mountpoint is not empty");
  expect(readdirSync(dirname(w.paths.secrets)).filter((f) => f.startsWith("secrets.plain"))).toEqual([]);
});

test("a moved plain folder left by an interrupted run is taken in before the cutover finishes", async () => {
  const w = world({ unmounted: true, failed: true });
  const moved = `${w.paths.secrets}.plain`;
  writeFileSync(join(w.paths.secrets, "delivered"), "x");
  renameSync(w.paths.secrets, moved);
  mkdirSync(w.paths.secrets);
  expect(await w.host.tidySecrets(async () => void w.log.push("backup"))).toContain("removed");
  expect(w.log).toContain("provision extra=delivered");
  expect(existsSync(moved)).toBe(false);
  expect(w.cutover()).toMatchObject({ state: "complete" });
});

test("an EnvironmentFile value wins over Environment= when resolving a vault path", async () => {
  const w = world({ unmounted: true, failed: true, envFile: true });
  const real = join(w.paths.data, "vault.enc");
  const decoy = join(w.paths.data, "decoy.enc");
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
  // systemd reads the file after Environment=: the vault taken in and removed is the file's, not the default.
  expect(existsSync(real)).toBe(false);
  expect(existsSync(join(decoy, "gocryptfs.conf"))).toBe(true);
  expect(w.cutover()).toMatchObject({ state: "complete" });
});

test("a plain secret below a path the old vault holds as a file is refused, never dropped", async () => {
  const w = world({ unmounted: true, failed: true, vaultFiles: { service: "x" } });
  mkdirSync(join(w.paths.secrets, "service"));
  writeFileSync(join(w.paths.secrets, "service/token"), "x");
  const error = await w.host.tidySecrets(async () => undefined).catch((e: unknown) => e);
  expect(String(error)).toContain("is not a directory");
  // The moved folder, and the secret that would have been lost, stay for a person to reconcile.
  expect(existsSync(join(`${w.paths.secrets}.plain`, "service/token"))).toBe(true);
  expect(w.cutover().state).toBe("failed");
});

test("a provision that fails keeps the moved plain folder until its release is stopped", async () => {
  const w = world({ unmounted: true, failed: true, provisionFails: true });
  writeFileSync(join(w.paths.secrets, "delivered"), "x");
  const error = await w.host.tidySecrets(async () => undefined).catch((e: unknown) => e);
  expect(String(error)).toContain("does not decrypt");
  // The release that had the plain folder bind-mounted is still running: its live directory is still there.
  expect(existsSync(join(`${w.paths.secrets}.plain`, "delivered"))).toBe(true);
  expect(w.cutover().state).toBe("failed");
});

test("a resumed run after the unmount removes the moved plaintext folder", async () => {
  const w = world({ unmounted: true, failed: true });
  const moved = `${w.paths.secrets}.plain`;
  mkdirSync(moved);
  writeFileSync(join(moved, "delivered"), "x");
  writeFileSync(join(w.paths.opt, "secrets-moved.dumped"), JSON.stringify({ ciphers: [join(w.paths.data, "vault.enc")] }));
  expect(await w.host.tidySecrets(async () => undefined)).toContain("removed");
  // The vault's dump already holds what the moved folder was imported into; the rebuilt plain view replaces it.
  expect(existsSync(moved)).toBe(false);
  expect(w.cutover()).toMatchObject({ state: "complete" });
});
