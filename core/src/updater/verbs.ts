// The owner's own root verbs: their authority is root on this host, so no review stands between them and the run, as with the host
// CLI before. `link` and `reset` run the kernel's entries inside its container, where the database and the vault are.
import { Refused } from "./manifest.ts";
import { Restart, EXIT_RESTART, runUpgrade } from "./run.ts";
import { Busy, withLock } from "./state.ts";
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
        console.log(JSON.stringify({ running: s ? s.to.release : null, phase: s?.phase ?? "none", exposure: w.expo.read(), alerts: (await w.store.alerts()).filter((a) => !a.acked) }, null, 2));
        return 0;
      }
      case "update": {
        const release = args[0];
        if (!release) throw new Error("usage: aidenhq-updater update <release>");
        const { manifest, sha256 } = await w.verified(release, true);
        const end = await withLock(w.dir, () => runUpgrade(w.host, w.store, manifest, { origin: "cli", manifestSha256: sha256 }));
        console.log(`${manifest.release}: ${end.phase}${end.why ? ` (${end.why})` : ""}`);
        return end.phase === "good" ? 0 : 1;
      }
      case "restore-dump": {
        await withLock(w.dir, async () => {
          await w.host.stop();
          await w.host.restoreDump();
        });
        console.log("the pre-upgrade dump is restored; start the release again with `aidenhq-updater update <release>`");
        return 0;
      }
      default:
        return 2;
    }
  } catch (e) {
    if (e instanceof Restart) return EXIT_RESTART;
    console.error(e instanceof Refused || e instanceof Busy || e instanceof Error ? e.message : String(e));
    return 1;
  }
}
