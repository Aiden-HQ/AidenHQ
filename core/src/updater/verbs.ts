// The owner's own root verbs: their authority is root on this host, so no review stands between them and the run, as with the host
// CLI before. `link` and `reset` run the kernel's entries inside its container, where the database and the vault are.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CoreManifest, runningOf } from "./decide.ts";
import { Refused } from "./manifest.ts";
import { Restart, EXIT_RESTART, runUpgrade } from "./run.ts";
import { Busy, withLock } from "./state.ts";
import { exec } from "./host.ts";
import { wire } from "./wire.ts";

export async function ownerVerb(cmd: string, args: string[]): Promise<number> {
  const w = wire();
  try {
    switch (cmd) {
      case "link": {
        const out = (await w.kernel(["setup-link"])).trim().split("\n").pop() ?? "";
        console.log(`open ${out} on this server's board address (it works once, for 24 hours)`);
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
          const from = existsSync(file) ? CoreManifest.nullable().parse(JSON.parse(readFileSync(file, "utf8"))) : null;
          if (!from) throw new Error("this dump records no release it belongs to: it is not restored by hand");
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
    if (e instanceof Restart) {
      // The new binary is on disk and the run is recorded: the service (still the old binary) restarts and resumes it.
      await exec(["systemctl", "restart", "aidenhq-updater.service"]);
      console.log("the updater replaced itself; its service restarted and carries the update on");
      return 0;
    }
    console.error(e instanceof Refused || e instanceof Busy || e instanceof Error ? e.message : String(e));
    return 1;
  }
}
