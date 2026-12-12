// `aidenhq-updater serve`: the service systemd runs. At every start it brings the computers network and its firewall rule back (a
// reboot or a Docker restart lost them), undoes an exposure switch it died in the middle of, carries an unfinished run on from its
// recorded phase, and then answers the kernel's seven verbs on the Unix socket while the background jobs (`JOBS` below) watch the host.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { UID } from "./compose.ts";
import { createApi, serveSocket } from "./api.ts";
import { recoverHost } from "./config.ts";
import { syncFirewall } from "./exposure.ts";
import { GRAFANA_TOKEN_MS, ensureGrafanaToken } from "./grafana-token.ts";
import { HOST_METRICS_MS } from "./host-metrics.ts";
import { checkPhases } from "./overdue.ts";
import { runningOf } from "./decide.ts";
import { EXIT_RESTART, Restart, resume, unfinished, withSettled } from "./run.ts";
import { Busy, withLock } from "./state.ts";
import { wire } from "./wire.ts";
import { errText, every } from "../kinds/index.ts";

const MIN = 60_000;

/**
 * What a start carries on, from the durable state: an interrupted exposure switch undone, an unfinished run resumed from its
 * recorded phase, then a secrets move a settled update could not finish. One pass at a time; the resume job asks for another
 * every minute until the startup pass has finished and while a run is unfinished (a database or Docker not up yet after a boot,
 * a lock someone else holds, or a kernel-started run that stopped short), so each retry starts again from state.json.
 */
function carryOn(w: ReturnType<typeof wire>): () => Promise<void> {
  let done = false;
  let running: Promise<void> | undefined;
  const pass = async () => {
    // Under the updater lock: an apply the root installer is making now is not an interrupted one.
    const undone = await withLock(w.dir, () => recoverHost(w.hostDeps));
    if (undone) await w.store.alert(`exposure-recovered:${Date.now()}`, undone.restored ? `A settings change (exposure ${undone.undone}) was cut short and has been undone: the board is back on its previous settings.` : `A settings change (exposure ${undone.undone}) was cut short and could not be undone: run the installer again to repair access.`);
    await withLock(w.dir, () => resume(w.host, w.store));
    if (!done) {
      // A boot rendered legacy's public firewall afresh (a host moved from legacy keeps it): the published ports go back into it.
      await withLock(w.dir, () => syncFirewall(w.ops, w.expo.read())).catch((e: unknown) => {
        if (e instanceof Busy) throw e;
        console.error("updater: syncing the firewall at the start failed", e);
      });
      // A move of the secrets out of the old encrypted vault folder that a settled update could not finish is finished now (whatever
      // the last run's outcome: no further update installs until it is).
      await withSettled(w.dir, w.store, async () => {
        const s = await w.store.read();
        const running = s ? runningOf(s) : null;
        // Only on a database that is the running release's own: a hard failure waits for the installer's repair, and a failed
        // reopen keeps the pre-upgrade dump of the release before it (the move's backup would replace it).
        if (!running || (s?.phase !== "good" && s?.phase !== "failed")) return;
        const line = await w.host.tidySecrets(() => w.host.dump(running));
        if (line) console.error(`updater: ${line}`);
      }).catch((e: unknown) => {
        // Busy: another command holds the lock; the next pass tries the start's work again.
        if (e instanceof Busy) throw e;
        console.error("updater: moving the secrets out of the old vault folder failed", e);
      });
    }
    done = true;
  };
  return async () => {
    if (running || (done && !(await unfinished(w.store)))) return;
    running = w.inTurn(pass)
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
    w.holdLauncher();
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
  // The socket and the jobs first: `/status` reads state.json without the lock, so the Updates page, settings readback and the
  // host's alerts work while an unfinished run resumes (a self-update restarts this process in the middle of most upgrades).
  const socket = join(dir, "updater.sock");
  rmSync(socket, { force: true });
  const api = createApi(w.api);
  const server = serveSocket(socket, (req) => api.fetch(req), { gid: UID });
  const resumeIfDue = carryOn(w);
  const grafana = { secrets: w.secrets, run: w.ops.run, alert: (id: string, text: string) => w.store.alert(id, text), refused: {}, held: {} };
  // Every background job and how often it runs. Each is its own: a slow one (a reboot's hold, a long sweep) delays no other.
  const jobs = [
    // Never awaited: a resumed phase that hangs must not stop the phases job reading its deadline.
    every("updater: resuming the unfinished work", MIN, async () => void resumeIfDue()),
    every("updater: the disk check", 15 * MIN, w.health.disk),
    every("updater: reclaiming Docker", 4 * 60 * MIN, () => w.reclaim("routine")),
    every("updater: joining the kernel to the module networks", MIN, w.networks),
    // An update in progress: a phase stuck past its deadline is raised (overdue.ts).
    every("updater: checking the update's phases", MIN, () => checkPhases(w.store, Date.now())),
    every("updater: watching /live", MIN, w.health.live),
    every("updater: watching the services", MIN, w.health.services),
    every("updater: the idle reboot check", MIN, () => w.reboot.step()),
    every("updater: converging deferred host packages", MIN, w.convergePackages),
    every("updater: making Grafana's Viewer token", GRAFANA_TOKEN_MS, async () => {
      // Whole under the updater's lock and only while no update is unfinished: it writes the vault through the kernel image, a
      // database writer an update's quiesce does not see. A busy lock skips the round.
      const line = await w.settledJob(() => ensureGrafanaToken(grafana)).catch((e: unknown) => {
        if (e instanceof Busy) return null;
        throw e;
      });
      if (line) console.error(`updater: ${line}`);
    }),
    every("updater: checking the route", 15 * MIN, () => w.route(Date.now())),
    every("updater: the dead-man ping", MIN, w.health.deadman),
    every("updater: writing the host metrics", HOST_METRICS_MS, w.hostMetrics),
  ];
  const stop = () => {
    for (const job of jobs) job.stop();
    server.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  console.error("updater: serving");
}
