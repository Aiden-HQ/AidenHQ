// The owner's own root verbs: their authority is root on this host, so no review stands between them and the run, as with the host
// CLI before. `link` and `reset` run the kernel's entries inside its container, where the database and the vault are.
import { chownSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { CoreManifest, isDev, phaseSeconds, runningOf, settled } from "./decide.ts";
import { UID, keyFingerprint, masterKeyFile, originOf } from "./compose.ts";
import { rolesOf, writeWhole } from "./host.ts";
import { LOCAL_REPOS_FILE, LOCAL_REPOS_FOR, backupLocalRepos, localReposDir, restoreLocalRepos } from "./local-repos.ts";

import { withLockWait as withLock } from "./state.ts";
import { exec } from "./host.ts";
import { BIN, SelfUpdated, sha256File, wire } from "./wire.ts";
import { WORKER, launch, updateRequest, updateWorker, workerDeps } from "./update-cli.ts";
import { errText } from "../kinds/index.ts";

/** What `pre-upgrade.dump.release` says: the release whose database the dump is, the sha256 of the dump and of its roles file, and
 *  the master key's fingerprint. */
const DumpRecord = z.object({ from: CoreManifest.nullable(), sha256: z.string(), roles: z.string().optional(), key: z.string().optional() });
/** The container files go; the release's next start writes each one again from the vault. */
const localReposFor = (from: string) => (existsSync(join(from, LOCAL_REPOS_FOR)) ? readFileSync(join(from, LOCAL_REPOS_FOR), "utf8").trim() : null);
const clearFolder = (dir: string) => {
  for (const f of existsSync(dir) ? readdirSync(dir) : []) rmSync(join(dir, f), { recursive: true, force: true });
};

export async function ownerVerb(cmd: string, args: string[]): Promise<number> {
  const w = wire();
  try {
    switch (cmd) {
      case "link": {
        const out = (await w.kernel(["setup-link"])).trim().split("\n").pop() ?? "";
        // The whole link at the board's own address (legacy `--link`), and for a local-only board the tunnel it opens through.
        const e = w.expo.read();
        console.log(`open ${originOf(e)}${out} (it works once, for 24 hours)`);
        if (e.mode === "local" && !e.lan) console.log(`the board listens on this server only: on the laptop, first run ${await w.installDeps({}).sshTunnel()}`);
        return 0;
      }
      case "reset": {
        const email = args[0];
        if (!email) throw new Error("usage: aidenhq-updater reset <email>");
        const out = (await w.kernel(["reset", email])).trim().split("\n").pop() ?? "";
        console.log(`open ${out}: it ends ${email}'s sessions and lets them enrol an authenticator again`);
        return 0;
      }
      case "status": {
        const s = await w.store.read();
        const running = s ? runningOf(s) : null;
        console.log(JSON.stringify({ running: running?.release ?? null, ...(running && isDev(running.release) ? { dev: running.kernel } : {}), phase: s?.phase ?? "none", last_run: s ? phaseSeconds(s, s.at) : {}, exposure: w.expo.read(), alerts: (await w.store.alerts()).filter((a) => !a.acked) }, null, 2));
        return 0;
      }
      case "update": {
        const req = updateRequest(args);
        // The run is systemd's, not this shell's: it survives the session dropping. The unit runs this same command as the worker.
        if (process.env[WORKER] !== "1") return await launch(args);
        return await updateWorker(workerDeps(w), req);
      }
      case "restore-dump": {
        let release = "";
        let restart = "";
        await withLock(w.dir, async () => {
          const s = await w.store.read();
          // An unfinished update resumes on its own (it may itself restore this dump): never dropped under it.
          if (s && !settled(s)) throw new Error(`the update to ${s.to.release} is unfinished (${s.phase}): it resumes by itself; restore once it has settled`);
          // The dump's own provenance, read before anything is dropped: a dump older than the last upgrade is restored as that release.
          const file = join(w.paths.dumps, "pre-upgrade.dump.release");
          const rec = existsSync(file) ? DumpRecord.parse(JSON.parse(readFileSync(file, "utf8"))) : null;
          const from = rec?.from ?? null;
          if (!rec || !from) throw new Error("this dump records no release it belongs to: it is not restored by hand");
          release = from.release;
          restart = isDev(from.release) ? `aidenhq-updater update --build ${from.kernel} --force` : from.upgrade === "manual" ? `aidenhq-updater install --release ${from.release}` : `aidenhq-updater update ${from.release} --force`;
          // The record binds the dump it was written for: a dump replaced after it (a kill between the two writes) is refused.
          if ((await sha256File(join(w.paths.dumps, "pre-upgrade.dump"))) !== rec.sha256) throw new Error("the dump on disk is not the one its release record was written for: it is not restored by hand");
          // Its roles file too, before anything stops: `restoreDump` applies it ahead of the dump, and a newer file than the one
          // recorded can drop a role the dump's grants name. A record written before roles were kept has none: this cluster's own
          // roles are the ones the dump expects.
          const roles = rolesOf(w.paths);
          const haveRoles = rec.roles !== undefined;
          if (haveRoles && (!existsSync(roles) || (await sha256File(roles)) !== rec.roles)) throw new Error("the roles file on disk is not the one its release record was written for: the dump and its roles are from different backups");
          const notStarted = await w.host.withAppsStopped(async (restored) => {
            await w.host.restoreDump({ roles: haveRoles });
            // From here the database is whole again: a start below this line writes to the restored one.
            restored();
            // The secrets are the restored database's: a container file written since (no row for it there) must not be taken in again.
            // The old encrypted vault, while it is still mounted, is that release's own and stays.
            if ((await exec(["mountpoint", "-q", w.paths.secrets])).code !== 0) clearFolder(w.paths.secrets);
            // The database is the one before the upgrade, so the record says the previous release runs (the attempted one is newer again).
            if (s) await w.store.write({ ...s, from, phase: "failed", last: "restored", why: `the pre-upgrade dump of ${from.release} was restored by hand`, at: new Date().toISOString() });
          });
          if (notStarted.length) throw new Error(`the dump is restored, but these app boxes did not start: ${notStarted.join("; ")}; run \`${restart}\` and redeploy each one that did not start`);
        });
        console.log(`the pre-upgrade dump is restored and the services are stopped (the apps that were running are started again); start ${release} again with \`${restart}\``);
        return 0;
      }
      case "backup": {
        // The dump an update makes before migrating, made now: copy the dumps folder and the master key off the server.
        await withLock(w.dir, async () => {
          const s = await w.store.read();
          if (!s || !settled(s) || !runningOf(s)) throw new Error("no release is running and settled: nothing to back up");
          // A rollback that failed may have half restored the database, and the dump is what `repair` restores from.
          if (s.phase === "failed_hard") throw new Error("the last rollback failed: run the installer again to repair it first; the dump on disk is the good one");
          // A release that never started would be dumped over the rollback the failed update still needs.
          if (s.phase === "failed_forward") throw new Error("the last update's release never started: restore its pre-upgrade dump first (`aidenhq-updater restore-dump`), so this dump is not replaced by the failed one");
          // The key on disk opens the vault (every row decrypts) before the dump that names it replaces the last one.
          if (!existsSync(masterKeyFile(w.paths))) throw new Error(`there is no master key at ${masterKeyFile(w.paths)}: a backup without it cannot be restored`);
          await w.secrets.get("auth_secret");
          await w.host.dump();
          // The local code host's repositories, which may be the only copy of the instance repository; none, none kept.
          const repos = localReposDir(w.paths.data);
          const image = runningOf(s)?.images.aidenhq;
          if (!image) throw new Error("the running release pins no kernel image");
          // Never left from an earlier backup: the archive and the dump it was made with are written together or not at all.
          for (const f of [LOCAL_REPOS_FILE, LOCAL_REPOS_FOR]) rmSync(join(w.paths.dumps, f), { force: true });
          if (await backupLocalRepos(exec, image, { repos, out: w.paths.dumps, exists: existsSync(repos) })) {
            const made = DumpRecord.parse(JSON.parse(readFileSync(join(w.paths.dumps, "pre-upgrade.dump.release"), "utf8")));
            writeWhole(join(w.paths.dumps, LOCAL_REPOS_FOR), `${made.sha256} ${await sha256File(join(w.paths.dumps, LOCAL_REPOS_FILE))}\n`, { mode: 0o600 });
          }
        });
        console.log(`the backup is in ${w.paths.dumps} (pre-upgrade.dump, pre-upgrade.roles.sql, pre-upgrade.dump.release, and ${LOCAL_REPOS_FILE} with ${LOCAL_REPOS_FOR} when this install keeps repositories locally); keep it with the master key ${masterKeyFile(w.paths)}`);
        return 0;
      }
      case "restore": {
        const from = args[0];
        if (!from) throw new Error("usage: aidenhq-updater restore <folder holding pre-upgrade.dump, pre-upgrade.roles.sql, pre-upgrade.dump.release and master.key, and codehost-local.tar with codehost-local.tar.for if the backup has them>");
        const files = { dump: "pre-upgrade.dump", roles: "pre-upgrade.roles.sql", record: "pre-upgrade.dump.release", key: "master.key" };
        for (const f of Object.values(files)) if (!existsSync(join(from, f))) throw new Error(`${from} has no ${f}`);
        const rec = DumpRecord.parse(JSON.parse(readFileSync(join(from, files.record), "utf8")));
        if (!rec.from || !rec.roles) throw new Error("this dump records no release or no roles: it was not made by `backup` or an update of this version");
        if ((await sha256File(join(from, files.dump))) !== rec.sha256 || (await sha256File(join(from, files.roles))) !== rec.roles) throw new Error("the dump or its roles file is not the one its record was written for");
        const key = readFileSync(join(from, files.key), "utf8").trim();
        if (Buffer.from(key, "base64").length !== 32 || Buffer.from(key, "base64").toString("base64") !== key) throw new Error(`${files.key} is not a master key`);
        if (!rec.key) throw new Error("this dump records no master key: it was made before the install had one");
        if (keyFingerprint(key) !== rec.key) throw new Error(`${files.key} is not the master key this dump was made with`);
        const dumped = rec.from;
        // An archive from another dump would put repositories missing commits the restored database names.
        if ((existsSync(join(from, LOCAL_REPOS_FILE)) || existsSync(join(from, LOCAL_REPOS_FOR))) && localReposFor(from) !== `${rec.sha256} ${existsSync(join(from, LOCAL_REPOS_FILE)) ? await sha256File(join(from, LOCAL_REPOS_FILE)) : "missing"}`) throw new Error(`${LOCAL_REPOS_FILE} is missing, was not made with this dump, or was not copied whole: run \`aidenhq-updater backup\` again, or remove it to restore without the repositories`);
        // The old encrypted vault, still mounted there, is the running release's own: its files are never cleared for a restore.
        if ((await exec(["mountpoint", "-q", w.paths.secrets])).code === 0) throw new Error(`${w.paths.secrets} is still the old encrypted vault: finish an update first, then restore`);
        await withLock(w.dir, async () => {
          const s = await w.store.read();
          const running = s && settled(s) ? runningOf(s) : null;
          if (running?.release !== dumped.release) throw new Error(`the dump is ${dumped.release}'s database: install that release on this server first (aidenhq-updater install --release ${dumped.release}), then restore`);
          // Nothing holds this server's own secret files while they are replaced by the backup's; the app boxes come back once the
          // restored release is up.
          const notStarted = await w.host.withAppsStopped(async (restored) => {
            // Restored straight from the backup's folder: this server's dump, roles and record stay in place until the database is in,
            // so a restore that fails leaves its own release's files (and the key they belong to) untouched and a rerun possible.
            // The local code host's repositories, before the database: a failure here leaves it untouched and the app boxes stopped, and a rerun starts over. The kernel
            // would otherwise provision an empty instance repository over them. A backup from before they were kept has none.
            const repos = resolve(from, LOCAL_REPOS_FILE);
            if (existsSync(repos)) {
              const image = running.images.aidenhq;
              if (!image) throw new Error(`${running.release} pins no kernel image`);
              const into = localReposDir(w.paths.data);
              mkdirSync(into, { recursive: true });
              await restoreLocalRepos(exec, image, { tar: repos, repos: into });
            }
            await w.host.restoreDump({ dump: join(from, files.dump), rolesFile: join(from, files.roles) });
            // From here the database is whole again: a start below this line writes to the restored one.
            restored();
            // The key as soon as the database it seals is restored, written whole while every container is stopped, before anything
            // else can fail.
            writeWhole(masterKeyFile(w.paths), `${key}\n`, { mode: 0o640 });
            if (process.getuid?.() === 0) chownSync(masterKeyFile(w.paths), 0, UID);
            // Then the pair this server keeps for its own rollback.
            for (const f of ["dump", "roles", "record"] as const) copyFileSync(join(from, files[f]), f === "roles" ? rolesOf(w.paths) : join(w.paths.dumps, files[f]));
            // This server's own container files go; the release's start writes each one again from the restored vault.
            clearFolder(w.paths.secrets);
            // The installed manifest, not the record's copy, and every container recreated: none keeps a single-file mount of the
            // old vault after the files and key changed.
            await w.host.up(running, { force: true });
            await w.host.ready(180_000);
          });
          if (notStarted.length) throw new Error(`the database and secrets are restored and the board is up, but these app boxes did not start: ${notStarted.join("; ")}; redeploy each one that did not start`);
        });
        console.log(`restored ${dumped.release}'s database and secrets; the board is up`);
        return 0;
      }
      default:
        return 2;
    }
  } catch (e) {
    // The binary was replaced for a newer-format release (every lock is released by now): the same command, by the new binary.
    if (e instanceof SelfUpdated) return Bun.spawnSync([BIN, ...process.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] }).exitCode ?? 1;
    console.error(errText(e));
    return 1;
  }
}
