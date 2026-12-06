// core/web is the Board web copied once from services/board/web. core/web/COPY-SNAPSHOT.txt holds the sha256 of every copied
// file (src/, public/, index.html) as it was at the copy, so the check does not move when the legacy Board changes. Every file
// under core/web whose bytes differ from that snapshot (or that has no counterpart in it) must be listed in core/web/PORTED.txt,
// one path per line relative to core/web, and nothing else may be. Later PRs port more files and update the manifest; the last
// one deletes the manifest, the snapshot and this check.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = "core/web";
const lines = (path: string) => readFileSync(join(root, path), "utf8").split("\n").filter(Boolean);
// The generated type and value snapshots (src/legacy, src/shared) have no counterpart by design: they are the port's own files.
const inScope = (rel: string) =>
  (rel === "index.html" || rel.startsWith("src/") || rel.startsWith("public/")) && !rel.startsWith("src/legacy/") && !rel.startsWith("src/shared/");
const walk = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

const snapshot = new Map(lines("COPY-SNAPSHOT.txt").map((l) => [l.slice(66), l.slice(0, 64)]));
const current = ["index.html", ...walk("src"), ...walk("public")].filter((rel) => existsSync(join(root, rel)) && inScope(rel));
const sha = (rel: string) => createHash("sha256").update(readFileSync(join(root, rel))).digest("hex");
// The union of both trees, so a deleted copied file is caught like an edited or added one.
const differing = [...new Set([...current, ...snapshot.keys()])].filter((rel) => !current.includes(rel) || snapshot.get(rel) !== sha(rel));
const manifest = lines("PORTED.txt").sort();
differing.sort();
const missing = differing.filter((f) => !manifest.includes(f));
const stale = manifest.filter((f) => !differing.includes(f));
if (missing.length || stale.length) {
  console.error(`core/web/PORTED.txt must list exactly the files that differ from core/web/COPY-SNAPSHOT.txt.`);
  for (const f of missing) console.error(`  differs, not listed: ${f}`);
  for (const f of stale) console.error(`  listed, identical: ${f}`);
  process.exit(1);
}
console.log(`web copy: ${differing.length} ported files, every other copied file matches the snapshot`);
