// The move off the old encrypted vault folder, once a release keeps its secrets in the database: the order of the host steps (on a
// recording exec), never deleting the old vault before the release runs again on the files the database vault writes.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHost, type Exec, type Paths } from "../../src/updater/index.ts";
import { manifest } from "./world.ts";

function world(o: { table?: boolean; provisionFails?: boolean; pruneFails?: boolean; unmounted?: boolean } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "tidy-"));
  const paths: Paths = { opt: join(tmp, "opt"), data: join(tmp, "data"), secrets: join(tmp, "data/secrets"), dumps: join(tmp, "data/dumps"), run: join(tmp, "run") };
  const etc = join(tmp, "etc");
  const home = join(tmp, "root");
  for (const d of [paths.opt, paths.secrets, join(paths.data, "vault.enc"), join(etc, "systemd/system/docker.service.d"), join(etc, "credstore.encrypted"), home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(paths.opt, "manifest.json"), JSON.stringify(manifest({ images: { ...manifest().images, gate: `ghcr.io/aiden-hq/gate@sha256:${"9".repeat(64)}` } })));
  writeFileSync(join(paths.data, "master.key"), "k");
  const files = { unit: join(etc, "systemd/system/aidenhq-core-vault.service"), dropIn: join(etc, "systemd/system/docker.service.d/aidenhq-core-vault.conf"), sealed: join(etc, "credstore.encrypted/aidenhq-core-vault"), recovery: join(home, "aidenhq-core-vault-recovery.txt") };
  for (const f of Object.values(files)) writeFileSync(f, "x");
  let mounted = !o.unmounted;
  const log: string[] = [];
  const exec: Exec = async (argv) => {
    const line = argv.join(" ");
    const step = line.includes(" provision ") ? `provision${line.includes("--prune") ? " --prune" : ""}` : line.includes("to_regclass") ? "table?" : line.startsWith("mountpoint") ? "mounted?" : line.replace(/^docker compose -p \S+ -f \S+ /, "compose ");
    log.push(`${step}${step === "compose up -d --remove-orphans" ? ` vault.enc=${existsSync(join(paths.data, "vault.enc"))}` : ""}`);
    if (step === "table?") return { code: 0, out: o.table === false ? "f\n" : "t\n", err: "" };
    if (step === "mounted?") return { code: mounted ? 0 : 1, out: "", err: "" };
    if (step.startsWith("provision") && o.provisionFails) return { code: 1, out: "", err: "secret x does not decrypt under this master key" };
    if (step === "provision --prune" && o.pruneFails) return { code: 1, out: "", err: "the database went away" };
    if (line === "systemctl enable --now aidenhq-core-vault.service") mounted = true;
    if (step === "compose config --services") return { code: 0, out: "postgres\nkernel\ngate\n", err: "" };
    if (line === "systemctl disable --now aidenhq-core-vault.service") {
      log.push(`  drop-in=${existsSync(files.dropIn)}`);
      mounted = false;
    }
    return { code: 0, out: "", err: "" };
  };
  const host = dockerHost({ paths, exec, etc, home, state: async () => ({ exposure: { mode: "local", lan: false }, launcher: false }), verifyRoute: async () => ({ ok: true }), exposeLocal: async () => undefined, selfReplace: async () => undefined });
  return { host, log, files, paths, gone: () => {
    const all: Record<string, string> = { ...files, "vault.enc": join(paths.data, "vault.enc") };
    return Object.fromEntries(Object.entries(all).map(([k, f]) => [k, !existsSync(f)]));
  } };
}

test("the old vault goes only after the release runs again on the database vault's files", async () => {
  const w = world();
  const backup = async () => void w.log.push("backup");
  expect(await w.host.tidySecrets(backup)).toContain("removed");
  expect(w.log.filter((l) => !["mounted?", "table?"].includes(l))).toEqual([
    // Everything of the old vault taken in while it is still mounted (no prune), then every service but Postgres stopped.
    "provision",
    // A dump holding the secrets replaces the one made before the table, while the old vault is still there.
    "backup",
    "compose config --services",
    // The launcher's apps and computers keep running: none mounts a file of the vault.
    "compose stop kernel gate",
    "systemctl daemon-reload",
    "systemctl disable --now aidenhq-core-vault.service",
    "  drop-in=false",
    // The plain folder, its files written by the vault (now pruned), the release up again, and only then the old vault deleted.
    "provision --prune",
    "compose up -d --remove-orphans vault.enc=true",
    "compose ps -q kernel",
    expect.stringContaining("docker network ls"),
    "systemctl daemon-reload",
  ]);
  expect(w.gone()).toEqual({ unit: true, dropIn: true, sealed: true, recovery: true, "vault.enc": true });
  // Done once: a later settle finds no unit and does nothing.
  w.log.length = 0;
  expect(await w.host.tidySecrets(backup)).toBeNull();
  expect(w.log).toEqual([]);
  // A run cut short after the unmount has its dump (marked): it starts the services again without making another.
  const resumed = world({ unmounted: true });
  writeFileSync(join(resumed.paths.opt, "secrets-moved.dumped"), "");
  expect(await resumed.host.tidySecrets(async () => void resumed.log.push("backup"))).toContain("removed");
  expect(resumed.log).not.toContain("backup");
  expect(resumed.log).toContain("compose up -d --remove-orphans vault.enc=true");
  expect(existsSync(join(resumed.paths.opt, "secrets-moved.dumped"))).toBe(false);
  // A vault unmounted by other hands, with no dump made: the dump comes first all the same.
  const bare = world({ unmounted: true });
  expect(await bare.host.tidySecrets(async () => void bare.log.push("backup"))).toContain("removed");
  expect(bare.log).toContain("backup");
});

test("a vault that cannot be opened, or a release without the table, leaves everything as it was", async () => {
  const none = async () => undefined;
  const bad = world({ provisionFails: true });
  await expect(bad.host.tidySecrets(none)).rejects.toThrow("does not decrypt");
  expect(bad.log.some((l) => l.startsWith("compose stop") || l.startsWith("systemctl"))).toBe(false);
  expect(Object.values(bad.gone()).every((g) => !g)).toBe(true);
  const old = world({ table: false });
  expect(await old.host.tidySecrets(none)).toBeNull();
  expect(Object.values(old.gone()).every((g) => !g)).toBe(true);
  // Files that cannot be written once the old vault is gone: it is mounted again and everything starts on it, nothing removed.
  const half = world({ pruneFails: true });
  await expect(half.host.tidySecrets(none)).rejects.toThrow("the database went away");
  expect(half.log.slice(-4)).toEqual(["systemctl enable --now aidenhq-core-vault.service", "systemctl daemon-reload", "mounted?", "compose up -d"]);
  // Nothing removed, Docker's vault drop-in included: that one goes back with the old vault.
  expect(Object.values(half.gone()).filter((g) => g)).toEqual([]);
  expect(existsSync(half.files.dropIn)).toBe(true);
  // A dump that fails (a full disk) stops it before anything is stopped or removed.
  const full = world();
  await expect(full.host.tidySecrets(async () => Promise.reject(new Error("no space left")))).rejects.toThrow("no space left");
  expect(full.log.some((l) => l.startsWith("compose stop") || l.startsWith("systemctl"))).toBe(false);
  expect(Object.values(full.gone()).every((g) => !g)).toBe(true);
});
