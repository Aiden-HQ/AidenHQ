// `aidenhq-updater serve`: the service systemd runs. At every start it brings the computers network and its firewall rule back (a
// reboot or a Docker restart lost them), undoes an exposure switch it died in the middle of, carries an unfinished run on from its
// recorded phase, and then answers the kernel's seven verbs on the Unix socket while the health loop watches the host.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { UID } from "./compose.ts";
import { createApi, serveSocket } from "./api.ts";
import { recoverExposure, syncFirewall } from "./exposure.ts";
import { startHealth } from "./health.ts";
import { startGrafanaToken } from "./grafana-token.ts";
import { startHostMetrics } from "./host-metrics.ts";
import { EXIT_RESTART, Restart, resume, unfinished, withSettled } from "./run.ts";
import { Busy, withLock } from "./state.ts";
import { wire } from "./wire.ts";
import { errText } from "../kinds/index.ts";

/**
 * What a start carries on, from the durable state: an interrupted exposure switch undone, an unfinished run resumed from its
 * recorded phase, then a secrets move a settled update could not finish. One pass at a time; the health loop asks for another
 * every minute until the startup pass has finished and while a run is unfinished (a database or Docker not up yet after a boot,
 * a lock someone else holds, or a kernel-started run that stopped short), so each retry starts again from state.json.
 */
function carryOn(w: ReturnType<typeof wire>): () => Promise<void> {
  let done = false;
  let running: Promise<void> | undefined;
  const pass = async () => {
    // Under the updater lock: a switch the root installer is making now is not an interrupted one.
    const undone = await withLock(w.dir, () => recoverExposure(w.ops, w.verifyExposure, w.expo));
    if (undone) await w.store.alert(`exposure-recovered:${Date.now()}`, undone.restored ? `An exposure switch to ${undone.undone} was cut short and has been undone: the board is back on its previous address.` : `An exposure switch to ${undone.undone} was cut short and could not be undone: run the installer again to repair access.`);
    await withLock(w.dir, () => resume(w.host, w.store));
    if (!done) {
      // A boot rendered legacy's public firewall afresh (a host moved from legacy keeps it): the published ports go back into it.
      await withLock(w.dir, () => syncFirewall(w.ops, w.expo.read())).catch((e: unknown) => {
        if (e instanceof Busy) throw e;
        console.error("updater: syncing the firewall at the start failed", e);
      });
      // A move of the secrets out of the old encrypted vault folder that a settled update could not finish is finished now.
      await withSettled(w.dir, w.store, async () => {
        const s = await w.store.read();
        if (s?.phase !== "good" || !s.settled) return;
        const line = await w.host.tidySecrets(() => w.host.dump(s.to));
        if (line) console.error(`updater: ${line}`);
      }).catch((e: unknown) => console.error("updater: moving the secrets out of the old vault folder failed", e));
    }
    done = true;
  };
  return async () => {
    if (running || (done && !(await unfinished(w.store)))) return;
    running = pass()
      .catch((e: unknown) => {
        if (e instanceof Restart) process.exit(EXIT_RESTART);
        // Busy: another updater command holds the lock (a kernel-started run in this process included); the next minute asks again.
        if (!(e instanceof Busy)) console.error("updater: carrying on the unfinished work failed (tried again in a minute):", errText(e));
      })
      .finally(() => (running = undefined));
  };
}

export async function serve(): Promise<void> {
  const w = wire();
  mkdirSync(w.dir, { recursive: true, mode: 0o700 });
  const dir = join(w.paths.run, "updater");
  mkdirSync(dir, { recursive: true });
  // The computers' firewall is a prerequisite for the launcher: Docker restarts the containers by itself after a reboot, so when the
  // rules cannot be loaded the launcher is stopped (and the owner told) rather than left running without them.
  await w.host.networkUp().catch(async (e: unknown) => {
    console.error("updater: the computers network did not come up", e);
    await w.ops.run([...w.compose, "stop", "launcher"]);
    // The launcher's containers outlive it (Docker's live restore keeps them): none runs without its firewall rule. CI runners go;
    // agent computers, jobs and checks stop; apps keep running on their own networks.
    const ps = await w.ops.run(["docker", "ps", "--filter", "label=aidenhq.sandbox", "--format", '{{.ID}} {{.Label "aidenhq.kind"}}']);
    const boxes = ps.out.split("\n").filter(Boolean).map((line) => line.split(" "));
    const runners = boxes.filter(([, kind]) => kind === "runner").map(([id]) => id ?? "");
    const others = boxes.filter(([, kind]) => kind !== "runner" && kind !== "app").map(([id]) => id ?? "");
    const rm = runners.length ? await w.ops.run(["docker", "rm", "-f", ...runners]) : { code: 0, err: "" };
    const stop = others.length ? await w.ops.run(["docker", "stop", ...others]) : { code: 0, err: "" };
    const stopped = ps.code === 0 && rm.code === 0 && stop.code === 0;
    if (!stopped) console.error("updater: the launcher's containers could not all be stopped", ps.err, rm.err, stop.err);
    await w.store.alert(`firewall:${Date.now()}`, `The firewall rules that keep agent computers off the host and your network could not be loaded (${errText(e)}), so ${stopped ? "the launcher, its agent computers and the CI runners are stopped. Agent computers and self-hosted CI pause" : "the launcher is stopped, but some agent computers or CI runners could not be stopped and may still run without the rules"} until this is fixed: check \`journalctl -u aidenhq-updater\`.`);
  });
  // The socket and the health loop first: `/status` reads state.json without the lock, so the Updates page, settings readback and
  // the host's alerts work while an unfinished run resumes (a self-update restarts this process in the middle of most upgrades).
  const socket = join(dir, "updater.sock");
  rmSync(socket, { force: true });
  const api = createApi(w.api);
  const server = serveSocket(socket, (req) => api.fetch(req), { gid: UID });
  const resumeIfDue = carryOn(w);
  // Asked for each minute but never awaited by the tick: a resumed phase that hangs must not stop the health loop reading its deadline.
  const health = startHealth(async () => {
    void resumeIfDue();
    await w.health.tick();
  });
  const metrics = startHostMetrics(w.hostMetrics);
  const dockerDf = w.dockerDfReader();
  const grafana = startGrafanaToken({ secrets: w.secrets, run: w.ops.run, alert: (id, text) => w.store.alert(id, text), guard: (fn) => withSettled(w.dir, w.store, fn).catch((e: unknown) => {
      if (e instanceof Busy) return undefined;
      throw e;
    }) });
  void resumeIfDue();
  const stop = () => {
    health.stop();
    metrics.stop();
    dockerDf.stop();
    grafana.stop();
    server.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  console.error("updater: serving");
}
