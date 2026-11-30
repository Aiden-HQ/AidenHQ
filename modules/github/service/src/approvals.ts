// Review ids of ship's App-made approve writes by PR (docs/design/github-identity.md "Approvals"): a session box's App token can post a review as the same bot, so an App approval counts toward a merge only when its id is recorded here (merge-gate.ts approvedAt). File beside the code host's other state; newest 2,000 PRs.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function approvals(dir: string) {
  const file = join(dir, "app-approvals.json");
  const all = (): Record<string, string[]> => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
  const key = (repo: string, n: number) => `${repo.toLowerCase()}#${n}`;
  return {
    of: (repo: string, n: number): string[] => all()[key(repo, n)] ?? [],
    record(repo: string, n: number, id: string | number): void {
      const a = all();
      const k = key(repo, n);
      const ids = [...new Set([...(a[k] ?? []), String(id)])];
      delete a[k]; // a re-recorded PR moves to the end: only the oldest are evicted
      a[k] = ids;
      const kept = Object.fromEntries(Object.entries(a).slice(-2000));
      writeFileSync(`${file}.tmp`, JSON.stringify(kept));
      renameSync(`${file}.tmp`, file);
    },
  };
}
