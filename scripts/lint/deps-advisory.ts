// A weekly report, advisory only (it never fails and is not a ratchet): `node scripts/lint/deps-advisory.ts`. It lists known vulnerabilities
// (OSV) in every Bun lockfile's packages, and each pin (Dockerfile, shell script, PyPI `==`, Go module) whose newest release at least
// 7 days old is a different version. The checks CI fails on are core/modules/ci/template/.github/supply-chain/; this is the list to act on.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cmpVersion, fetchRetry, getJson, versions, DAY } from "../../core/modules/ci/template/.github/supply-chain/best-version.ts";
import { parseBunLock } from "../../core/modules/ci/template/.github/supply-chain/npm-age.ts";
import { scanFile, wanted, type Pin } from "../../core/modules/ci/template/.github/supply-chain/pins.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repo, encoding: "utf8" }).split("\0").filter(Boolean);
const read = (f: string) => readFileSync(repo + f, "utf8");

/** The `name@version` of every registry package a bun.lock installs. */
export function lockPackages(text: string): string[] {
  return Object.values(parseBunLock(text).packages ?? {}).flatMap((e) => (typeof e[0] === "string" && e[1] === "" ? [e[0]] : []));
}

/** The module and version of each requirement in a go.mod. */
export function goRequires(text: string): { module: string; version: string }[] {
  return [...text.matchAll(/^\s*(?:require\s+)?([\w.~/-]+\.[\w.~/-]+)\s+(v\d\S*)/gm)].map((m) => ({ module: m[1]!, version: m[2]! }));
}

const bare = (tag: string) => tag.replace(/^.*?(?=v?\d+(\.\d+)*$)/, ""); // `bun-v1.4.5` is v1.4.5

/** The newest release of a pin at least 7 days old, in the pin's own tag family (a `bun-v` or `v` prefix, a `-trixie-slim` suffix). */
async function newest(p: Pin, now: number): Promise<string | undefined> {
  const old = (published: string) => now - Date.parse(published) >= 7 * DAY;
  if (p.kind === "github-release") {
    const prefix = /^(.*?)v?\d+(\.\d+)*$/.exec(p.version!)?.[1] ?? "";
    const tag = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}v?\\d+(\\.\\d+)*$`);
    const releases: { tag_name: string; published_at: string; prerelease: boolean; draft: boolean }[] = await getJson(`https://api.github.com/repos/${p.package}/releases?per_page=50`);
    return releases.filter((r) => !r.prerelease && !r.draft && tag.test(r.tag_name) && old(r.published_at)).map((r) => r.tag_name).sort((a, b) => cmpVersion(bare(b), bare(a)))[0];
  }
  // A docker tag's family is the tag with its version swapped for a wildcard: 24.23.0-trixie-slim is `*-trixie-slim`.
  const name = p.kind === "docker" ? `${p.package}:${p.version!.replace(/\d+(\.\d+)*/, "*")}` : p.package;
  return (await versions(p.kind, name, { now })).filter((v) => old(v.published)).map((v) => v.version).sort((a, b) => cmpVersion(b, a))[0];
}

async function goNewest(module: string, now: number): Promise<string | undefined> {
  const path = module.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
  const listed = (await (await fetchRetry(`https://proxy.golang.org/${path}/@v/list`)).text()).split("\n").filter((v) => v && !v.includes("-")).sort(cmpVersion).reverse();
  for (const v of listed.slice(0, 8)) if (now - Date.parse((await getJson<{ Time: string }>(`https://proxy.golang.org/${path}/@v/${v}.info`)).Time) >= 7 * DAY) return v;
}

async function main() {
  const now = Date.now();
  console.log("Known vulnerabilities (OSV) in lockfile packages:");
  for (const lock of tracked.filter((f) => /(^|\/)bun\.lock$/.test(f))) {
    const pkgs = [...new Set(lockPackages(read(lock)))].map((id) => ({ id, at: id.lastIndexOf("@") }));
    for (let i = 0; i < pkgs.length; i += 500) {
      const batch = pkgs.slice(i, i + 500);
      const res = await fetchRetry("https://api.osv.dev/v1/querybatch", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ queries: batch.map((p) => ({ package: { name: p.id.slice(0, p.at), ecosystem: "npm" }, version: p.id.slice(p.at + 1) })) }) })
        .then((r) => r.json() as Promise<{ results: { vulns?: { id: string }[] }[] }>) // as: OSV's documented querybatch response
        .catch((e: unknown) => { console.log(`  ${lock}: ${batch.length} packages not checked (${e instanceof Error ? e.message : e})`); return { results: [] }; });
      res.results.forEach((r, j) => r.vulns?.length && console.log(`  ${lock}: ${batch[j]!.id}: ${r.vulns.map((v) => v.id).join(", ")}`));
    }
  }
  console.log("Pins with a newer release at least 7 days old:");
  for (const f of tracked.filter((f) => wanted(f))) {
    for (const p of scanFile(f, read(f)).pins.filter((p) => ["docker", "pypi", "npm", "github-release"].includes(p.kind) && p.version)) {
      try {
        const best = await newest(p, now);
        if (best && best !== p.version && cmpVersion(bare(best), bare(p.version!)) > 0) console.log(`  ${p.at}: ${p.package} ${p.version} -> ${best}`);
      } catch (e) { console.log(`  ${p.at}: ${p.package} ${p.version}: not checked (${e instanceof Error ? e.message : e})`); }
    }
  }
  for (const f of tracked.filter((f) => /(^|\/)go\.mod$/.test(f))) {
    for (const r of goRequires(read(f))) {
      const newest = await goNewest(r.module, now).catch(() => undefined); // ignore: a module the proxy cannot list is left out of the report
      if (newest && newest !== r.version && cmpVersion(newest, r.version) > 0) console.log(`  ${f}: ${r.module} ${r.version} -> ${newest}`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
