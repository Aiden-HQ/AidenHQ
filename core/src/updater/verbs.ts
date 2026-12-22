// The owner's own root verbs: their authority is root on this host, so no review stands between them and the run, as with the host
// CLI before. `link` and `reset` run the kernel's entries inside its container, where the database and the vault are.
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDev, lastRun, restoreRefusal, restoreSteps, runningOf, settled } from "./decide.ts";
import { UID, keyFingerprint, masterKeyFile, originOf } from "./compose.ts";
import { reachLine } from "./exposure.ts";
import { writeWhole } from "./host.ts";
import { KEEP, POINTER, adopt, backupDirOf, checkGeneration, generationIn, listGenerations, readRecord } from "./dumps.ts";
import { holdsRelease, rebuildBase } from "./dev-build.ts";
import { Refused, fetchPublished, readChannel } from "./manifest.ts";
import { LOCAL_REPOS_FILE, addLocalRepos, localReposDir, pairedLocalRepos, restoreLocalRepos } from "./local-repos.ts";
import { KEY_WRAPS_FILE, NoKeyWraps, askSecret, keyWraps, type Exported } from "./key-wraps.ts";

import { withLockWait } from "./state.ts";
import { BIN, SelfUpdated, wire } from "./wire.ts";
import { WORKER, launch, updateRequest, updateWorker, workerDeps } from "./update-cli.ts";
import { errText } from "../kinds/index.ts";

/** The container files go; the release's next start writes each one again from the vault. */
/** 32 bytes in canonical base64, as the kernel reads a master key (`readMasterKey`). */
const canonicalKey = (text: string) => Buffer.from(text, "base64").length === 32 && Buffer.from(text, "base64").toString("base64") === text;

/** What a backup needs first, said to the owner. */
const NEEDS: Record<"first-run" | "signin" | "password" | "wrong-password" | "recovery", string> = {
  "first-run": "first run has not finished (the owner has not signed in for the first time, or a setup link is open): finish it, then back up",
  signin: "the owner has no password and the board signs in with its own accounts: set the `login` setting back to oidc, then back up",
  password: "the owner's password did not wrap the key: run the backup again",
  "wrong-password": "that is not the owner's password: nothing was written; run the backup again",
  recovery: "the owner signs in through an identity provider and has no recovery code yet: sign in to the board, save the code it shows, then back up",
};

const clearFolder = (dir: string) => {
  for (const f of existsSync(dir) ? readdirSync(dir) : []) rmSync(join(dir, f), { recursive: true, force: true });
};

/** `stdin`: where `--password-stdin` reads (the process's own by default); `lockWaitMs`: how long a busy lock is waited for. */
export async function ownerVerb(cmd: string, args: string[], o: Parameters<typeof wire>[0] & { stdin?: AsyncIterable<Uint8Array>; lockWaitMs?: number; updateHost?: Parameters<typeof workerDeps>[1] } = {}): Promise<number> {
  const { stdin, lockWaitMs, updateHost, ...wireOpts } = o;
  const w = wire(wireOpts);
  const withLock = <T,>(dir: string, fn: () => Promise<T>) => withLockWait(dir, fn, lockWaitMs);
  try {
    switch (cmd) {
      case "link": {
        const out = (await w.kernel(["setup-link"])).trim().split("\n").pop() ?? "";
        // The whole link at the board's own address, and for a local-only board the tunnel it opens through.
        const e = w.expo.read();
        console.log(`open ${originOf(e)}${out} (it works once, for 24 hours)`);
        const macVm = process.env.AIDENHQ_HOST_KIND === "mac-vm";
        if (e.mode === "local" && !e.lan && !macVm) console.log(`the board listens on this server only: on the laptop, first run ${await w.installDeps({}).sshTunnel()}`);
        console.log(reachLine(e, macVm));
        return 0;
      }
      case "reset": {
        const email = args[0];
        if (!email) throw new Error("usage: aidenhq-updater reset <email>");
        const out = (await w.kernel(["reset", email])).trim().split("\n").pop() ?? "";
        console.log(`open ${out}: it ends ${email}'s sessions and lets them enrol an authenticator again`);
        console.log(reachLine(w.expo.read(), process.env.AIDENHQ_HOST_KIND === "mac-vm"));
        return 0;
      }
      case "status": {
        const s = await w.store.read();
        const running = s ? runningOf(s) : null;
        console.log(JSON.stringify({ running: running?.release ?? null, ...(running && isDev(running.release) ? { dev: running.kernel } : {}), phase: s?.phase ?? "none", last_run: lastRun(s), exposure: w.expo.read(), alerts: (await w.store.alerts()).filter((a) => !a.acked) }, null, 2));
        return 0;
      }
      case "update": {
        const req = updateRequest(args);
        // The run is systemd's, not this shell's: it survives the session dropping. The unit runs this same command as the worker.
        if (process.env[WORKER] !== "1") {
          // The unit does not inherit this shell's environment: an opt-out given here is recorded before it starts.
          await w.telemetry.ensure().catch((e: unknown) => console.error("updater: recording the telemetry opt-out failed:", errText(e)));
          return await launch(args, w.exec);
        }
        return await updateWorker(workerDeps(w, updateHost), req);
      }
      case "list-dumps": {
        const all = listGenerations(w.paths.dumps);
        if (!all.length) throw new Error(`${w.paths.dumps} holds no dump generation`);
        for (const [i, x] of all.entries()) console.log(`${x.name}  ${x.release ?? "(no release recorded)"}  ${x.at}${i === 0 ? "  (current, the default)" : ""}`);
        return 0;
      }
      case "restore-dump": {
        // Exactly `restore-dump` or `restore-dump --generation <name>`: any other argument is refused before anything is touched.
        if (!(args.length === 0 || (args.length === 2 && args[0] === "--generation" && args[1] && !args[1].startsWith("-")))) throw new Error("usage: aidenhq-updater restore-dump [--generation <name>]  (`list-dumps` shows the names)");
        const wanted = args[1];
        let release = "";
        let restart = "";
        await withLock(w.dir, async () => {
          const s = await w.store.read();
          // An unfinished update resumes on its own (it may itself restore this dump): never dropped under it.
          if (s && !settled(s)) throw new Error(`the update to ${s.to.release} is unfinished (${s.phase}): it resumes by itself; restore once it has settled`);
          // The dump's own provenance, read before anything is dropped: a dump older than the last upgrade is restored as that release.
          const g = generationIn(w.paths.dumps, wanted);
          const rec = g ? readRecord(g) : null;
          const from = rec?.from ?? null;
          if (!g || !rec || !from) throw new Error("this dump records no release it belongs to: it is not restored by hand");
          release = from.release;
          restart = isDev(from.release) ? `aidenhq-updater update --build ${from.kernel} --force` : from.upgrade === "manual" ? `aidenhq-updater install --release ${from.release}` : `aidenhq-updater update ${from.release} --force`;
          // The record binds the dump and the roles file it was written for, checked before anything stops (`restoreDump` checks
          // again before the drop): a newer roles file than the one recorded can drop a role the dump's grants name. A record
          // written before roles were kept has none: this cluster's own roles are the ones the dump expects.
          await checkGeneration(g, rec);
          // The dump's vault opens only with the master key it was made under (an interrupted `restore` may have written another).
          if (rec.key && !(existsSync(masterKeyFile(w.paths)) && canonicalKey(readFileSync(masterKeyFile(w.paths), "utf8").trim()) && keyFingerprint(readFileSync(masterKeyFile(w.paths), "utf8")) === rec.key)) throw new Error(`${masterKeyFile(w.paths)} is not the master key this dump was made with: restoring it would leave its secrets unreadable`);
          const haveRoles = rec.roles !== undefined;
          const notStarted = await w.host.withAppsStopped(async (restored) => {
            await w.host.restoreDump({ roles: haveRoles, ...(wanted ? { generation: wanted } : {}) });
            // From here the database is whole again: a start below this line writes to the restored one.
            restored();
            // The secrets are the restored database's: a container file written since (no row for it there) must not be taken in again.
            // The old encrypted vault, while it is still mounted, is that release's own and stays.
            if ((await w.exec(["mountpoint", "-q", w.paths.secrets])).code !== 0) clearFolder(w.paths.secrets);
            // The database is the one before the upgrade, so the record says the previous release runs (the attempted one is newer again).
            if (s) await w.store.write({ ...s, from, phase: "failed", last: "restored", why: `the pre-upgrade dump of ${from.release} was restored by hand`, at: new Date().toISOString() });
          });
          if (notStarted.length) throw new Error(`the dump is restored, but these app boxes did not start: ${notStarted.join("; ")}; run \`${restart}\` and redeploy each one that did not start`);
        });
        console.log(`the pre-upgrade dump is restored and the services are stopped (the apps that were running are started again); start ${release} again with \`${restart}\``);
        return 0;
      }
      case "backup": {
        // A dump of the database now, with the local repositories and the owner's key wraps, in a dumps folder of its own (`backup`):
        // an update's dump never replaces it, and a backup that fails leaves the last good one. It opens on any server with the
        // owner's password or recovery code (docs/design/master-key.md); the master key stays here.
        const keys = keyWraps(w.exec, w.compose, w.paths);
        let withWraps = false;
        await withLock(w.dir, async () => {
          const s = await w.store.read();
          if (!s || !settled(s) || !runningOf(s)) throw new Error("no release is running and settled: nothing to back up");
          // A rollback that failed may have half restored the database: that is not backed up.
          if (s.phase === "failed_hard") throw new Error("the last rollback failed: run the installer again to repair it first; the dump on disk is the good one");
          // Nor the database of a release that never started.
          if (s.phase === "failed_forward") throw new Error("the last update's release never started: fix it forward or restore its pre-upgrade dump (`aidenhq-updater restore-dump`) first");
          // The key on disk opens the vault (every row decrypts) before anything is dumped.
          if (!existsSync(masterKeyFile(w.paths))) throw new Error(`there is no master key at ${masterKeyFile(w.paths)}: the vault cannot be opened`);
          await w.secrets.get("auth_secret");
          // The owner's wraps before the dump, enrolling an owner who has none from the password (one attempt): a backup is never made
          // that a clean server cannot open.
          // A release from before password-opened backups (the newest updater runs it after a rollback) makes the backup as it did:
          // it opens with this server's master key.
          let first: Exported | undefined;
          try {
            first = await keys.export({});
            if ("need" in first && first.need === "password") first = await keys.export({ password: await askSecret("password", args.includes("--password-stdin"), stdin) });
          } catch (e) {
            if (!(e instanceof NoKeyWraps)) throw e;
          }
          if (first && "need" in first) throw new Error(NEEDS[first.need]);
          withWraps = first !== undefined;
          // The local code host's repositories, which may be the only copy of the instance repository, go into the same generation.
          const repos = localReposDir(w.paths.data);
          const image = runningOf(s)?.images.aidenhq;
          if (!image) throw new Error("the running release pins no kernel image");
          await w.host.dump(undefined, {
            into: backupDirOf(w.paths.dumps),
            add: async (gen, sha256) => {
              // Read again once the dump is taken: a password change, a new recovery code or a sign-in switch meanwhile would leave
              // wraps that do not open the dumped database's owner, so nothing is published.
              if (first) {
                const again = await keys.export({ dump: sha256 });
                if ("need" in again || "need" in first || again.stamp !== first.stamp || JSON.stringify(again.wraps) !== JSON.stringify(first.wraps) || again.file === undefined)
                  throw new Error("the owner's sign-in changed while the backup ran (a password change, a recovery code or the sign-in setting): nothing was published; run the backup again");
                writeWhole(join(gen, KEY_WRAPS_FILE), JSON.stringify(again.file));
              }
              await addLocalRepos(w.exec, image, { repos, exists: existsSync(repos), gen, sha256 });
            },
          });
        });
        console.log(
          withWraps
            ? `the backup is the folder ${backupDirOf(w.paths.dumps)} (\`${POINTER}\` and the dump folder it names, with ${KEY_WRAPS_FILE}, and ${LOCAL_REPOS_FILE} when this install keeps repositories locally): copy it whole. It restores on any server with the owner's password, or with the recovery code for an owner who signs in through an identity provider.`
            : `the backup is the folder ${backupDirOf(w.paths.dumps)}: copy it whole. This release predates password-opened backups, so keep this server's master key ${masterKeyFile(w.paths)} with it.`,
        );
        return 0;
      }
      case "restore": {
        const fromArg = args.find((a) => !a.startsWith("--"));
        const from = fromArg ? resolve(fromArg) : undefined;
        if (!from) throw new Error(`usage: aidenhq-updater restore [--password-stdin] <a copy of the backup folder (\`${POINTER}\` and the dump folder it names, or pre-upgrade.dump, pre-upgrade.roles.sql and pre-upgrade.dump.release with master.key from an older backup)>`);
        const KEY = "master.key";
        const g = generationIn(from);
        if (!g) throw new Error(`${from} holds no dump: neither \`${POINTER}\` nor pre-upgrade.dump`);
        for (const f of [g.roles, g.record]) if (!existsSync(f)) throw new Error(`${from} has no ${f.slice(from.length + 1)}`);
        const rec = readRecord(g);
        if (!rec?.from || !rec.roles) throw new Error("this dump records no release or no roles: it was not made by `backup` or an update of this version");
        await checkGeneration(g, rec).catch(() => {
          throw new Error("the dump or its roles file is not the one its record was written for");
        });
        if (!rec.key) throw new Error("this dump records no master key: it was made before the install had one");
        const recKey = rec.key;
        const kept = existsSync(join(from, KEY)) ? readFileSync(join(from, KEY), "utf8").trim() : undefined;
        if (kept !== undefined && !canonicalKey(kept)) throw new Error(`${KEY} is not a master key`);
        if (kept !== undefined && keyFingerprint(kept) !== recKey) throw new Error(`${KEY} is not the master key this dump was made with`);
        const wrapsFile = g.name ? join(dirname(g.record), KEY_WRAPS_FILE) : undefined;
        const dumped = rec.from;
        // An archive from another dump would put repositories missing commits the restored database names.
        const repos = await pairedLocalRepos(from, g, rec);
        // An old encrypted vault whose move never finished (its secrets are in the database already) is still mounted there: its files are
        // never cleared for a restore.
        if ((await w.exec(["mountpoint", "-q", w.paths.secrets])).code === 0) throw new Error(`${w.paths.secrets} is still the old encrypted vault: stop and remove its unit (aidenhq-core-vault or aidenhq-vault), then restore`);
        await withLock(w.dir, async () => {
          const s = await w.store.read();
          const running = s && settled(s) ? runningOf(s) : null;
          // This server must run the dump's own release: for a dev build, its base release with its commit built again on top.
          if (running?.release !== dumped.release) {
            const { install, build } = restoreSteps(dumped);
            // A base the distro has since pruned gives way to a required stop the commit contains. With GitHub unreachable, the base.
            const published = (r: string) => fetchPublished(w.source, r).then(() => true, (e: unknown) => !(e instanceof Refused));
            const instead = build ? await (async () => rebuildBase(install, build, { published, stops: (await readChannel(w.source)).stops, holds: (sha, r) => holdsRelease(w.fetch, sha, r, w.source) }))().catch((e: unknown) => { if (e instanceof Refused) throw e; return install; }) : install;
            throw new Error(restoreRefusal(running?.release ?? null, dumped, from, instead));
          }
          // The key that opens the backup (docs/design/master-key.md), found under the lock and before anything changes: the master key
          // kept in the folder (an older backup, or the old server's key), else this server's own when the dump was made here, else the
          // owner's password or recovery code over the backup's wraps, opened in a one-shot of this release's kernel image that answers
          // only a wrap under this server's master key. A wrong one is refused here, before anything stops.
          const own = existsSync(masterKeyFile(w.paths)) && canonicalKey(readFileSync(masterKeyFile(w.paths), "utf8").trim()) && keyFingerprint(readFileSync(masterKeyFile(w.paths), "utf8")) === recKey;
          const asked = kept === undefined && !own;
          if (asked && !(wrapsFile && existsSync(wrapsFile))) throw new Error(`${from} has no ${KEY_WRAPS_FILE} (a backup made before an owner's password could open it): copy the old server's ${KEY} into the folder`);
          const keys = keyWraps(w.exec, w.compose, w.paths);
          const wrap = asked && wrapsFile ? await keys.open(wrapsFile, rec.sha256, await askSecret("password or recovery code", args.includes("--password-stdin"), stdin)) : undefined;
          if (asked && wrap === undefined) throw new Error("that password or recovery code does not open this backup: nothing was changed");
          // Nothing holds this server's own secret files while they are replaced by the backup's; the app boxes come back once the
          // restored release is up.
          const notStarted = await w.host.withAppsStopped(async (restored) => {
            // Restored straight from the backup's folder: this server's dump, roles and record stay in place until the database is in,
            // so a restore that fails leaves its own release's files (and the key they belong to) untouched and a rerun possible.
            // The local code host's repositories, before the database: a failure here leaves it untouched and the app boxes stopped, and a rerun starts over. The kernel
            // would otherwise provision an empty instance repository over them. A backup from before they were kept has none.
            if (repos) {
              const image = running.images.aidenhq;
              if (!image) throw new Error(`${running.release} pins no kernel image`);
              const into = localReposDir(w.paths.data);
              mkdirSync(into, { recursive: true });
              await restoreLocalRepos(w.exec, image, { tar: repos, repos: into });
            }
            await w.host.restoreDump({ from });
            // Opened by the password: the data key is wrapped under this server's master key before anything may write to the
            // restored database (a failure leaves the app boxes stopped, and a rerun starts over).
            if (wrap !== undefined) await keys.server(wrap);
            // A kept key as soon as the database it opens is restored, written whole while every container is stopped, before
            // anything else can fail.
            if (kept !== undefined) {
              writeWhole(masterKeyFile(w.paths), `${kept}\n`, { mode: 0o640 });
              if (process.getuid?.() === 0) chownSync(masterKeyFile(w.paths), 0, UID);
            }
            // Then the dump this server keeps for its own rollback. The backup's is adopted when this server's key opens it; a database
            // opened by the password now holds this server's own wrap, so it is dumped again instead.
            if (wrap !== undefined) await w.host.dump(running);
            else adopt(w.paths.dumps, g, KEEP, running);
            // This server's own container files go; the release's start writes each one again from the restored vault.
            clearFolder(w.paths.secrets);
            // From here the restore is whole (database, key, rollback dump): a start below this line writes to it. A failure above
            // leaves the app boxes stopped, so a rerun drops nothing they wrote.
            restored();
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
