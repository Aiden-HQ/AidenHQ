// Stands in for the kernel under its watchdog: pings, supervises a worker of its own, blocks its loop once, drains on SIGTERM.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { pingParent, supervise, type Supervised } from "../../../src/proc/index.ts";

const log = process.env.LOG_FILE ?? "";
pingParent(100);
let worker: Supervised | undefined;
process.on("SIGTERM", () => {
  const serving = worker?.pid();
  setTimeout(() => {
    // Its worker still serves through the drain: the same process, never killed and restarted.
    appendFileSync(log, `drained, worker ${serving && worker?.pid() === serving ? "up" : "gone"}\n`);
    process.exit(7);
  }, 1000);
});
const once = process.env.BLOCK_ONCE_FILE;
if (once && !existsSync(once)) {
  writeFileSync(once, "");
  setTimeout(() => { const until = Date.now() + 10_000; while (Date.now() < until); }, 300);
} else {
  // A worker of its own, as the kernel has (not in the blocked one: a SIGKILLed kernel's workers die by bwrap's --die-with-parent).
  worker = supervise({ name: "worker", argv: [process.execPath, new URL("./child.ts", import.meta.url).pathname], env: { PATH: process.env.PATH ?? "" }, cwd: process.cwd(), livenessMs: 1000, backoff: { firstMs: 100, maxMs: 1000 }, ipc: "node" });
}
appendFileSync(log, `up ${process.pid}\n`);
if (process.env.EXIT_CODE) setTimeout(() => process.exit(Number(process.env.EXIT_CODE)), 300);
setInterval(() => undefined, 60_000);
