import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Real git for the code tests: a command run as a fixed author with no user config, and bare repos standing in for a code host's.

/** Runs `cmd` in `cwd` and returns its trimmed output; a non-zero exit throws with its stderr. */
export const sh = async (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out.trim();
};

/** A bare repo at `bare` whose main has one commit per entry of `commits` (each the files it writes, path to text); returns each commit's sha, oldest first. */
export async function bareRepo(bare: string, commits: Record<string, string>[]): Promise<string[]> {
  const work = mkdtempSync(join(tmpdir(), "ahq-repo-"));
  try {
    await sh(work, "git", "init", "-q", "-b", "main");
    const shas: string[] = [];
    for (const [i, files] of commits.entries()) {
      for (const [p, t] of Object.entries(files)) {
        mkdirSync(join(work, p, ".."), { recursive: true });
        writeFileSync(join(work, p), t);
      }
      await sh(work, "git", "add", "-A");
      await sh(work, "git", "commit", "-q", "-m", `c${i}`);
      shas.push(await sh(work, "git", "rev-parse", "HEAD"));
    }
    await sh(tmpdir(), "git", "clone", "-q", "--bare", work, bare);
    return shas;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
