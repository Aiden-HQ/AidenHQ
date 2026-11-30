// Which task (and branch) opened each PR the code host opened, in the cache dir's pr-tasks.json: written on a `pr` write; read by Flow, the merge queue, siblings and ship (/internal/ship/openers).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const file = (dir: string) => join(dir, "pr-tasks.json");
export const readPrTasks = (cacheDir: string): Record<string, { task: string; branch: string; held?: boolean }> => (existsSync(file(cacheDir)) ? JSON.parse(readFileSync(file(cacheDir), "utf8")) : {});
/** Records the opener, and whether its `ship:stop` label is the publisher's hold (`held`: a publish without `--hold` lifts only a hold, never a person's label; a record written without it keeps what it had). Written whole or not at all. */
export function notePrTask(cacheDir: string, url: string, v: { task: string; branch: string; held?: boolean }) {
  const all = readPrTasks(cacheDir);
  writeFileSync(`${file(cacheDir)}.tmp`, JSON.stringify({ ...all, [url.toLowerCase()]: { ...all[url.toLowerCase()], ...v } }));
  renameSync(`${file(cacheDir)}.tmp`, file(cacheDir));
}
