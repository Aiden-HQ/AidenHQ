// The launcher inside the hosted host: the same control protocol and box listener a server runs (core/launcher), over the
// Kubernetes runtime. The kernel reaches it at host:8201, boxes at host:8200. Its state folder is the data claim's own
// `launcher/`, so a box's run folders are subPaths of the same disk.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { controlServer, sweepJobs } from "../../launcher/api.ts";
import { loadConfig } from "../../launcher/config.ts";
import { boxServer } from "../../launcher/forward.ts";
import { Hint, LAUNCHER_HEADER } from "../../launcher/protocol.ts";
import type { Runtime } from "../../launcher/runtime.ts";
import { BOX_PORT, DATA_ROOT, KERNEL_PORT, LAUNCHER_PORT } from "./names.ts";
import { log } from "../kinds/index.ts";

export function startLauncher(o: { rt: (stopGraceS: number) => Runtime; keyFile: string; claudeImage?: string; ciRunnerImage?: string; dataRoot?: string }): { stop(): void } {
  const state = join(o.dataRoot ?? DATA_ROOT, "launcher");
  mkdirSync(state, { recursive: true });
  const cfg = loadConfig({
    LAUNCHER_LISTEN: `0.0.0.0:${LAUNCHER_PORT}`,
    LAUNCHER_BOX_LISTEN: `0.0.0.0:${BOX_PORT}`,
    LAUNCHER_BOX_URL: `http://host:${BOX_PORT}`,
    LAUNCHER_STATE: state,
    LAUNCHER_KEY_FILE: o.keyFile,
    KERNEL_URL: `http://kernel:${KERNEL_PORT}`,
    SANDBOX_RUNTIME: "runsc",
    ...(o.claudeImage ? { LAUNCHER_CLAUDE_IMAGE: o.claudeImage } : {}),
    // The release's CI runner image: runner pods run it.
    ...(o.ciRunnerImage ? { LAUNCHER_CI_RUNNER_IMAGE: o.ciRunnerImage } : {}),
  });
  const rt = o.rt(cfg.stopGraceS);
  const control = controlServer(cfg, rt);
  const box = boxServer({ kernelUrl: cfg.kernelUrl, key: cfg.key, retryMs: cfg.forwardRetryMs });
  const ended = new AbortController();
  // A box that ended is a hint to the kernel to look now (as on a server); a lost POST is the reconciler's to find.
  // The watcher also ends Pending pods past their deadline: an API error restarts it after a pause, until the host stops.
  void (async () => {
    while (!ended.signal.aborted) {
      try {
        for await (const e of rt.ended(ended.signal)) {
          if (e.kind === "app" || e.kind === "job" || e.kind === "claude") continue;
          const hint: Hint = { id: e.id, gen: e.gen, exitCode: e.exitCode };
          // ignore: a hint the kernel misses is found by its reconciler
          fetch(`${cfg.kernelUrl}/sandbox/hint`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cfg.key}`, [LAUNCHER_HEADER]: cfg.key }, body: JSON.stringify(hint), signal: AbortSignal.timeout(5000) }).catch(() => undefined);
        }
      } catch (e) {
        log("error", "launcher", "exits (watching again in 10 s):", e);
        await Bun.sleep(10_000);
      }
    }
  })();
  // A check or job past its time limit is stopped, and a job long past it removed.
  const timer = setInterval(() => {
    void (async () => {
      const list = await rt.list();
      for (const b of list) if (b.state === "running" && b.deadline !== null && b.deadline < Date.now()) await rt.stop(b.name, 0);
      await sweepJobs(rt, cfg.state, list, Date.now());
    })().catch((e: unknown) => log("error", "launcher", "sweep:", e));
  }, cfg.sweepMs);
  control.listen(cfg.control.port, cfg.control.host);
  box.listen(cfg.box.port, cfg.box.host);
  return {
    stop() {
      clearInterval(timer);
      ended.abort();
      control.closeClaude();
      control.close();
      box.close();
    },
  };
}
