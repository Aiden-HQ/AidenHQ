import type { Gh } from "./api.ts";
import { dig, isRec, list, str } from "./json.ts";

// pr_window reads the first page of each of a pull request's lists (a hundred reviews, events, comments, files and checks,
// twenty threads). The rest are paged in here, as legacy velocity.ts complete() did: each list by its own named document, from
// the cursor the last page ended at, up to the same page limits (GitHub lists at most 3,000 files; threads are twenty a page).
// A list that hits its limit stays partly read (`hasNextPage` true), and a partly read list never removes rows.
type List = { path: string[]; document: string; max: number; head?: boolean };
const LISTS: List[] = [
  { path: ["reviews"], document: "pr_reviews", max: 20 },
  { path: ["timelineItems"], document: "pr_timeline", max: 20 },
  { path: ["comments"], document: "pr_comments", max: 20 },
  { path: ["reviewThreads"], document: "pr_threads", max: 100 },
  { path: ["files"], document: "pr_files", max: 30 },
  { path: ["hc", "nodes", "0", "commit", "statusCheckRollup", "contexts"], document: "pr_checks", max: 20, head: true },
];

const at = (node: unknown, path: string[]): unknown => dig(node, ...path.map((k) => (/^\d+$/.test(k) ? Number(k) : k)));

/** A pull request node with every list read to its end (or its limit): a copy, the page's own node is never changed. */
export async function completed(gh: Gh, repo: string, node: unknown): Promise<unknown> {
  const [owner = "", name = ""] = repo.split("/");
  const number = dig(node, "number");
  if (!isRec(node) || typeof number !== "number") return node;
  const copy: unknown = structuredClone(node);
  for (const l of LISTS) {
    const conn = at(copy, l.path);
    if (!isRec(conn)) continue;
    // The head the first page was read at, by its oid.
    const oid = l.head ? str(dig(copy, "hc", "nodes", 0, "commit", "oid")) : "";
    for (let pages = 0; dig(conn, "pageInfo", "hasNextPage") === true && pages < l.max; pages++) {
      const r = await gh.graphql(l.document, { owner, name, after: str(dig(conn, "pageInfo", "endCursor")), ...(l.head ? { oid } : { number }) });
      const next = at(dig(r.data, "repository"), l.head ? ["object", "statusCheckRollup", "contexts"] : ["pullRequest", ...l.path]);
      if (!isRec(next)) throw new Error(`GitHub answered no ${l.document} page for ${repo}#${number}`);
      conn["nodes"] = [...list(conn["nodes"]), ...list(next["nodes"])];
      conn["pageInfo"] = next["pageInfo"];
    }
  }
  return copy;
}

/** GraphQL's changed files have no old path: a pull request with a rename reads its files again over REST for `previous_filename` (a renamed row stays without one where that read fails). */
export async function previousPaths(gh: Gh, repo: string, number: number, rows: { table: string; row: Record<string, unknown> }[]): Promise<void> {
  const renamed = rows.filter((x) => x.table === "pr_file" && x.row["status"] === "renamed");
  if (!renamed.length) return;
  const before = new Map<string, string>();
  for (let page = 1; page <= 30 && before.size < renamed.length; page++) {
    const r = await gh.read(`/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
    const files = r.status < 300 ? list(r.body) : [];
    for (const f of files) if (str(dig(f, "previous_filename"))) before.set(str(dig(f, "filename")), str(dig(f, "previous_filename")));
    if (files.length < 100) break;
  }
  for (const x of renamed) x.row["previous_path"] = before.get(str(x.row["path"])) ?? null;
}
