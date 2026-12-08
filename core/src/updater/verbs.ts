// The owner's own root verbs: their authority is root on this host, so no review stands between them and the run, as with the host
// CLI before. `link` and `reset` run the kernel's entries inside its container, where the database and the vault are.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CoreManifest, runningOf } from "./decide.ts";
import { originOf } from "./compose.ts";

import { Restart, EXIT_RESTART, runUpgrade } from "./run.ts";
import { withLock } from "./state.ts";
import { exec } from "./host.ts";
import { BIN, SelfUpdated, sha256File, wire } from "./wire.ts";
import { errText } from "../kinds/index.ts";

export async function ownerVerb(cmd: string, args: string[]): Promise<number> {
  const w = wire();
  try {
    switch (cmd) {
      case "link": {
        const out = (await w.kernel(["setup-link"])).trim().split("\n").pop() ?? "";
        // The whole link at the board's own address (legacy `--link`), and for a local-only board the tunnel it opens through.
        const e = w.expo.read();
        console.log(`open ${originOf(e)}${out} (it works once, for 24 hours)`);
        if (e.mode === "local" && !e.lan) console.log(`the board's address is on this server only: on the laptop, first run ${await w.installDeps({}).sshTunnel()}`);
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
        console.log(JSON.stringify({ running: s ? (runningOf(s)?.release ?? null) : null, phase: s?.phase ?? "none", exposure: w.expo.read(), alerts: (await w.store.alerts()).filter((a) => !a.acked) }, null, 2));
        return 0;
      }
      case "update": {
        const release = args[0];
        if (!release) throw new Error("usage: aidenhq-updater update <release>");
        const { manifest, sha256 } = await w.verified(release, true, true);
        const end = await withLock(w.dir, () => runUpgrade(w.host, w.store, manifest, { origin: "cli", manifestSha256: sha256 }));
        console.log(`${manifest.release}: ${end.phase}${end.why ? ` (${end.why})` : ""}`);
        return end.phase === "good" ? 0 : 1;
      }
      case "restore-dump": {
        await withLock(w.dir, async () => {
          const s = await w.store.read();
          // The dump's own provenance, read before anything is dropped: a dump older than the last upgrade is restored as that release.
          const file = join(w.paths.dumps, "pre-upgrade.dump.release");
          const rec = existsSync(file) ? z.object({ from: CoreManifest.nullable(), sha256: z.string() }).parse(JSON.parse(readFileSync(file, "utf8"))) : null;
          const from = rec?.from ?? null;
          if (!rec || !from) throw new Error("this dump records no release it belongs to: it is not restored by hand");
          // The record binds the dump it was written for: a dump replaced after it (a kill between the two writes) is refused.
          if ((await sha256File(join(w.paths.dumps, "pre-upgrade.dump"))) !== rec.sha256) throw new Error("the dump on disk is not the one its release record was written for: it is not restored by hand");
          await w.host.stop();
          await w.host.restoreDump();
          // The database is the one before the upgrade, so the record says the previous release runs (the attempted one is newer again).
          if (s) await w.store.write({ ...s, from, phase: "failed", last: "restored", why: `the pre-upgrade dump of ${from.release} was restored by hand`, at: new Date().toISOString() });
        });
        console.log("the pre-upgrade dump is restored and the services are stopped; start a release with `aidenhq-updater update <release>`");
        return 0;
      }
      default:
        return 2;
    }
  } catch (e) {
    // The binary was replaced for a newer-format release (every lock is released by now): the same command, by the new binary.
    if (e instanceof SelfUpdated) return Bun.spawnSync([BIN, ...process.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] }).exitCode;
    if (e instanceof Restart) {
      // The new binary is on disk and the run is recorded: the service (still the old binary) restarts and resumes it.
      await exec(["systemctl", "restart", "aidenhq-updater.service"]);
      console.log("the updater replaced itself; its service restarted and carries the update on");
      return 0;
    }
    console.error(errText(e));
    return 1;
  }
}
