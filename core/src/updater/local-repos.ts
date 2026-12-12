// The local code host's repositories (the kernel's `codehost-local` folder) in a backup: they may be the only copy of the instance
// repository. Both steps run git from the release's kernel image, since the host need not have git.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { UID } from "./compose.ts";
import { type DumpRecord, type Generation, sha256File } from "./dumps.ts";
import { failure, writeWhole, type Exec } from "./host.ts";

export const LOCAL_REPOS_FILE = "codehost-local.tar";
/** Beside the archive: the sha256 of the dump it was made with (the record's), so a dump replaced since never pairs with it. */
export const LOCAL_REPOS_FOR = "codehost-local.tar.for";

// Each repo is mirror-cloned (git reads its refs, then the objects they name: a push or a gc running meanwhile cannot leave a ref
// without its object) and the clones are tarred. `$1` the repos, `$2` the folder the tar goes to; the staging folder is removed.
export const SNAPSHOT_SH = `set -eu
stage="$2/.codehost-stage"
trap 'rm -rf "$stage" "$2/${LOCAL_REPOS_FILE}.partial"' EXIT
rm -rf "$stage"; mkdir "$stage"
for r in "$1"/*.git "$1"/.*.git; do
  [ -d "$r" ] || continue
  n=\${r##*/}
  # The repos are the kernel's user's and this runs as root: the clone's upload-pack is its own process, which drops \`-c\`, so it
  # gets the exception itself. Its errors are the failure's message.
  git -c safe.directory='*' clone -q --mirror --no-local --upload-pack="git -c safe.directory='*' upload-pack" "$r" "$stage/$n"
  git -c safe.directory='*' -C "$stage/$n" symbolic-ref HEAD "$(git -c safe.directory='*' -C "$r" symbolic-ref HEAD)"
done
tar -C "$stage" -cf "$2/${LOCAL_REPOS_FILE}.partial" .
mv "$2/${LOCAL_REPOS_FILE}.partial" "$2/${LOCAL_REPOS_FILE}"
`;

// The repos in the tar replace the same-named ones here, each checked whole (every ref's objects present) before the kernel can see
// it, then handed to the kernel's user. A rerun after a failure starts over. `$1` the tar, `$2` the repos, `$3` the kernel's owner (uid:gid).
export const RESTORE_SH = `set -eu
tmp="$2/.restore-stage"
trap 'rm -rf "$tmp"' EXIT
rm -rf "$tmp"; mkdir "$tmp"
chown "$3" "$2"
tar -xf "$1" -C "$tmp" --no-same-owner
for r in "$tmp"/*.git "$tmp"/.*.git; do
  [ -d "$r" ] || continue
  git -c safe.directory='*' -C "$r" fsck --connectivity-only --no-dangling >/dev/null
done
for r in "$tmp"/*.git "$tmp"/.*.git; do
  [ -d "$r" ] || continue
  rm -rf "$2/\${r##*/}"
  mv "$r" "$2/"
  chown -R "$3" "$2/\${r##*/}"
done
`;

const docker = (image: string, mounts: string[], script: string, args: string[]) => [
  "docker", "run", "--rm", "--network", "none", "--security-opt", "no-new-privileges", "--user", "0:0", "--entrypoint", "sh",
  ...mounts.flatMap((m) => ["-v", m]), image, "-c", script, "sh", ...args,
];

/** Where the kernel keeps org `local` under the install's data folder. */
export const localReposDir = (data: string) => join(data, "kernel", "codehost-local");

async function backupLocalRepos(run: Exec, image: string, o: { repos: string; out: string; exists: boolean }): Promise<boolean> {
  if (!o.exists) return false;
  const r = await run(docker(image, [`${o.repos}:/repos:ro`, `${o.out}:/out`], SNAPSHOT_SH, ["/repos", "/out"]), { timeoutMs: 1_800_000 });
  if (r.code !== 0) throw failure("archiving the local code host's repositories", r);
  return true;
}

export async function restoreLocalRepos(run: Exec, image: string, o: { tar: string; repos: string }): Promise<void> {
  const r = await run(docker(image, [`${o.tar}:/in/${LOCAL_REPOS_FILE}:ro`, `${o.repos}:/repos`], RESTORE_SH, [`/in/${LOCAL_REPOS_FILE}`, "/repos", `${UID}:${UID}`]), { timeoutMs: 1_800_000 });
  if (r.code !== 0) throw failure("restoring the local code host's repositories", r);
}

/** The archive and its pairing line (the dump's digest, the archive's), written into a backup's generation before it is published:
 *  the two are published together or not at all. None when there are no local repositories. */
export async function addLocalRepos(run: Exec, image: string, o: { repos: string; exists: boolean; gen: string; sha256: string }): Promise<void> {
  if (!(await backupLocalRepos(run, image, { repos: o.repos, out: o.gen, exists: o.exists }))) return;
  writeWhole(join(o.gen, LOCAL_REPOS_FOR), `${o.sha256} ${await sha256File(join(o.gen, LOCAL_REPOS_FILE))}\n`, { mode: 0o600 });
}

/** A backup's archive, checked against its dump: in its generation, else at the folder's top (where the older layout kept it, and
 *  where a copy may have put it). Null when the backup has none; throws when it is cut short or was made with another dump. */
export async function pairedLocalRepos(folder: string, g: Generation, rec: DumpRecord): Promise<string | null> {
  const has = (d: string) => existsSync(join(d, LOCAL_REPOS_FILE)) || existsSync(join(d, LOCAL_REPOS_FOR));
  const dir = g.name && has(dirname(g.dump)) ? dirname(g.dump) : folder;
  const tar = join(dir, LOCAL_REPOS_FILE);
  const pairing = join(dir, LOCAL_REPOS_FOR);
  if (!existsSync(tar) && !existsSync(pairing)) return null;
  const want = `${rec.sha256} ${existsSync(tar) ? await sha256File(tar) : "missing"}`;
  if (!existsSync(pairing) || readFileSync(pairing, "utf8").trim() !== want) throw new Error(`${LOCAL_REPOS_FILE} is missing, was not made with this dump, or was not copied whole: run \`aidenhq-updater backup\` again, or remove it to restore without the repositories`);
  return tar;
}
