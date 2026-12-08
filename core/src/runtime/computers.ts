// The agent computers in the release kernel: the launcher's control address and key, the code host the install has (GitHub through the
// App's vault files, plus the local bare repos), and the model price and key the box gateway uses. Absent a computer image in the
// release, none of it is wired and `code_session` refuses `not_wired`.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { codeHostFor, githubCodeHost, localCodeHost, type CodeHost, type GatewayDeps, type PublishFacts, type PushScope, type SessionHarness } from "../sandbox/index.ts";
import type { WorkspaceId } from "../kinds/index.ts";
import { fileVault, type AppMints } from "../modhost/index.ts";
import type { Models } from "../models/index.ts";

type Env = Record<string, string | undefined>;
// The coding computers: the launcher, the code host the install has, and legacy's repo scope. The box routes mount on the
// kernel listener (`http`), and the reconciler starts with the engine.
export type SandboxOpts = {
  launcher: { url: string; key(): string; boxUrl: string };
  codeHost: CodeHost;
  // The bare repos of org `local` (the local code host's), whose change requests a module declaring `local_repos` serves.
  localRepos?: string;
  // The kernel's git cache lives here.
  dataDir: string;
  // The repos sessions may reach (the agents orgs, the product repo, the Maintainer's and Ship's listed repos, `local/*`;
  // never the instance repo) and the agents orgs. Default deny.
  scope: Pick<PushScope, "listed" | "agentsOrgs">;
  // The publish rules' facts: the product and instance repos, the platform role and where security fixes open PRs.
  // Absent, sessions run and nothing is pushed: pushes need the install's protected repos named.
  // `holderTools`: absent, the loaded modules' `publish_scope` holder tools.
  publish?: Omit<PushScope, "listed" | "agentsOrgs" | "holderTools"> & Partial<Pick<PushScope, "holderTools">>;
  // Who owns a branch's open PRs (3b's code host and Ship); absent, any open PR refuses the push.
  facts?: PublishFacts;
  price: GatewayDeps["price"];
  openrouterKey(): string | undefined;
  image(): string;
  skillDir?(ws: WorkspaceId, id: string): string | undefined;
  harness?(agent: { models: unknown }, plan: boolean): SessionHarness;
  // Phase 5's live `computers_max`; absent, the settings view's value, else the host's memory in GB / 1.5 within 4..64.
  computersMax?(ws: WorkspaceId): number;
  upstream?: string;
  backstopMs?: number;
  // How long an agent box may show no progress before it is stopped (default legacy's 35 minutes; a test shortens it).
  stallMs?: number;
  prebuildEveryMs?: number;
  // GitHub's API address for the CI runners' registration tokens (tests: a stub); unset, api.github.com.
  githubApi?: string;
};

// The install's GitHub Apps as connections' account `app` (the code host's own, and the checker's): wired whether or not computers run, so writes go as them too.
// `api`: where GitHub lives (a test points it at its fake).
export const installApps = (vault: ReturnType<typeof fileVault>, o: { api?: string } = {}): AppMints => ({
  install: githubCodeHost((name) => vault.get(name), o).app,
  checker: githubCodeHost((name) => vault.get(name), { ...o, names: { id: "secrets/github/github_checker_app_id", key: "secrets/github/github_checker_app_key", label: "GitHub checker App" } }).app,
});

/**
 * The install's repositories as the owner's settings, read live through `get`: the agents org (the github module's
 * `github_fleet_org`), the instance repo (the core's `instance_repo`) and the product repo (`github_product_repo`).
 */
export function repoSettings(get: (key: string) => unknown): { agentsOrgs(): string[]; instanceRepo(): string | undefined; productRepo(): string | undefined } {
  const text = (key: string) => String(get(key) ?? "").trim() || undefined;
  // The fleet org, then `local`: the local code host's repositories are an agents org of every install (legacy's `@agents` with codehost-local on).
  return { agentsOrgs: () => [text("github_fleet_org"), "local"].filter((o): o is string => Boolean(o)), instanceRepo: () => text("instance_repo"), productRepo: () => text("github_product_repo") };
}

export function computersOpts(env: Env, o: { vault: ReturnType<typeof fileVault>; models: Models; dataDir: string; /** The owner's own GitHub sign-in token (the github connection's default account), once the module host is up: the code host's credential where the App is not installed. */ owner?: () => Promise<string | undefined> } & ReturnType<typeof repoSettings>): SandboxOpts | undefined {
  const image = env.AIDENHQ_COMPUTER_IMAGE;
  const url = env.AIDENHQ_LAUNCHER_URL;
  const boxUrl = env.AIDENHQ_LAUNCHER_BOX_URL;
  const keyFile = env.AIDENHQ_LAUNCHER_KEY_FILE;
  if (!image || !url || !boxUrl || !keyFile) return undefined;
  return {
    launcher: { url, boxUrl, key: () => readFileSync(keyFile, "utf8").trim() },
    codeHost: codeHostFor({ local: localCodeHost(join(o.dataDir, "codehost-local")), github: githubCodeHost((name) => o.vault.get(name), o.owner ? { owner: o.owner } : {}) }),
    localRepos: join(o.dataDir, "codehost-local"),
    dataDir: o.dataDir,
    // Never the instance repo, wherever it lives (legacy `reach`): it changes only through apply.
    scope: { listed: (repo) => repo.toLowerCase() !== o.instanceRepo()?.toLowerCase() && (repo.startsWith("local/") || o.agentsOrgs().some((org) => repo.startsWith(`${org}/`))), agentsOrgs: o.agentsOrgs },
    price: (model) => {
      // The box gateway serves OpenRouter sessions only (a plan session calls its vendor itself), whichever provider the agents use.
      const c = o.models.catalog("openrouter");
      return c === "cold" ? "cold" : (c.models.find((m) => m.id === model) ?? "unlisted");
    },
    // The publish rules' facts (a pushed branch is judged against them): the owner's settings, read live; an install that names
    // none has no instance or product repo to protect, and no platform role.
    publish: { instanceRepo: o.instanceRepo, productRepo: o.productRepo, platform: () => false, securityPrs: () => undefined },
    openrouterKey: () => o.vault.get("openrouter_key"),
    image: () => image,
  };
}

/**
 * The install's own local instance repository (`local/<name>`, the `instance_repo` default) exists from the first start: a bare repo
 * under the local code host's folder with one empty commit on `main`. One that exists, or an instance repo on GitHub, is left alone.
 */
export async function provisionInstanceRepo(localDir: string, repo: string | undefined): Promise<void> {
  const [owner, name] = (repo ?? "").split("/");
  if (owner !== "local" || !name) return;
  const dir = join(localDir, `${name}.git`);
  if (existsSync(join(dir, "HEAD"))) return;
  mkdirSync(localDir, { recursive: true });
  const env = { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: localDir, GIT_AUTHOR_NAME: "AidenHQ", GIT_AUTHOR_EMAIL: "aidenhq@localhost", GIT_COMMITTER_NAME: "AidenHQ", GIT_COMMITTER_EMAIL: "aidenhq@localhost" };
  const git = async (args: string[], stdin?: string) => {
    const p = Bun.spawn(["git", ...args], { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe", env });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) throw new Error(`git ${args[0]} failed provisioning ${repo}: ${err.trim()}`);
    return out.trim();
  };
  // Built beside its place and renamed in once it has its commit: an interrupted start leaves nothing the host would call reachable.
  const building = `${dir}.building`;
  rmSync(building, { recursive: true, force: true });
  await git(["init", "--bare", "-q", "-b", "main", building]);
  const tree = await git(["--git-dir", building, "mktree"], "");
  const commit = await git(["--git-dir", building, "commit-tree", tree, "-m", "instance repository"]);
  await git(["--git-dir", building, "update-ref", "refs/heads/main", commit]);
  renameSync(building, dir);
}
