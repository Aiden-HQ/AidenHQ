// `aidenhq-updater serve`: the service systemd runs. At every start it brings the computers network and its firewall rule back (a
// reboot or a Docker restart lost them), undoes an exposure switch it died in the middle of, carries an unfinished run on from its
// recorded phase, and then answers the kernel's five verbs on the Unix socket while the health loop watches the host.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { UID } from "./compose.ts";
import { createApi, serveSocket } from "./api.ts";
import { recoverExposure } from "./exposure.ts";
import { startHealth } from "./health.ts";
import { EXIT_RESTART, Restart, resume } from "./run.ts";
import { Busy, withLock } from "./state.ts";
import { wire } from "./wire.ts";

export async function serve(): Promise<void> {
  const w = wire();
  mkdirSync(w.dir, { recursive: true, mode: 0o700 });
  const dir = join(w.paths.run, "updater");
  mkdirSync(dir, { recursive: true });
  await w.host.networkUp().catch((e: unknown) => console.error("updater: the computers network did not come up", e));
  // Under the updater lock: a switch the root installer is making now is not an interrupted one.
  const undone = await withLock(w.dir, () => recoverExposure(w.ops, w.verifyExposure, w.expo)).catch((e: unknown) => {
    if (!(e instanceof Busy)) console.error("updater: recovering an interrupted exposure switch failed", e);
    return null;
  });
  if (undone) await w.store.alert(`exposure-recovered:${Date.now()}`, undone.restored ? `An exposure switch to ${undone.undone} was cut short and has been undone: the board is back on its previous address.` : `An exposure switch to ${undone.undone} was cut short and could not be undone: run the installer again to repair access.`);
  try {
    await withLock(w.dir, () => resume(w.host, w.store));
  } catch (e) {
    if (e instanceof Restart) process.exit(EXIT_RESTART);
    if (!(e instanceof Busy)) console.error("updater: resuming an unfinished run failed", e);
  }
  const socket = join(dir, "updater.sock");
  rmSync(socket, { force: true });
  const api = createApi(w.api);
  const server = serveSocket(socket, (req) => api.fetch(req), { gid: UID });
  const health = startHealth(w.health.tick);
  const stop = () => {
    health.stop();
    server.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  console.error("updater: serving");
}
