import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "../until.ts";

const watchdog = new URL("../fixtures/proc/kernel-watchdog.ts", import.meta.url).pathname;
const start = (env: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "watchdog-"));
  const log = join(dir, "log");
  const proc = Bun.spawn([process.execPath, watchdog], { env: { PATH: process.env.PATH ?? "", LOG_FILE: log, ...env, ...(env.BLOCK_ONCE_FILE === "" ? { BLOCK_ONCE_FILE: join(dir, "blocked") } : {}) }, stdio: ["ignore", "inherit", "inherit"] });
  const lines = () => { try { return readFileSync(log, "utf8").trim().split("\n"); } catch { return []; } };
  return { proc, lines, ups: () => lines().filter((l) => l.startsWith("up ")).map((l) => Number(l.slice(3))) };
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a blocked kernel is killed from outside and restarted; SIGTERM drains it and the watchdog exits with its code", async () => {
  const w = start({ BLOCK_ONCE_FILE: "" });
  try {
    await until("a second kernel", async () => w.ups().length >= 2, 8_000);
    const [first, second] = w.ups();
    expect(second).not.toBe(first);
    expect(alive(first ?? 0)).toBe(false);
    w.proc.kill("SIGTERM");
    expect(await w.proc.exited).toBe(7);
    expect(w.lines().at(-1)).toBe("drained, worker up");
    expect(alive(second ?? 0)).toBe(false);
  } finally {
    w.proc.kill("SIGKILL");
  }
}, 20_000);

test("a kernel that exits on its own ends the watchdog with its code, without a restart", async () => {
  const w = start({ EXIT_CODE: "3" });
  expect(await w.proc.exited).toBe(3);
  expect(w.ups()).toHaveLength(1);
}, 10_000);
