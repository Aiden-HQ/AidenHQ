import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { createEngine } from "../src/deploy.js";
import { createPlatform } from "../src/platform.js";
import { parseApp } from "../src/registry.js";
import { assertOwner, runArgv, scriptCommand } from "../src/run.js";
import { openStore } from "../src/store.js";

const app = parseApp({ name: "demo", repo: "example-org/x", owner: "app-maintainer", description: "d" });
const pkg = JSON.stringify({ scripts: { "seed:backfill": "node dist/scripts/seed-backfill.js", migrate: "node dist/scripts/migrate.js" } });

describe("app_run validation", () => {
  it("runs only a script the app's package.json declares, by a plain name", () => {
    expect(scriptCommand(pkg, "seed:backfill")).toBe("node dist/scripts/seed-backfill.js");
    expect(() => scriptCommand(pkg, "seed")).toThrow(/no script "seed"/);
    for (const bad of ["-v", "x; rm -rf /", "Seed", "a b", "$(id)", ""]) expect(() => scriptCommand(pkg, bad)).toThrow(/bad script name/);
    expect(() => scriptCommand(undefined, "migrate")).toThrow(/no package.json/);
  });
  it("only the app's owner may ask", () => {
    expect(() => assertOwner(app, "app-maintainer")).not.toThrow();
    expect(() => assertOwner(app, "chief-of-staff")).toThrow(/only demo's owner/);
  });
  it("execs argv, never a shell string", () => {
    expect(runArgv("app", "seed:backfill", 600_000)).toEqual(["exec", "-T", "-e", "npm_config_cache=/tmp/.npm", "-e", "npm_config_update_notifier=false", "app", "timeout", "-k", "10", "600", "npm", "run", "seed:backfill"]);
    expect(() => runArgv("app", "x;id", 1000)).toThrow();
  });
});

describe("app_run plans against the healthy running commit, never one that failed its probes", () => {
  // A real platform: runPlan reads store.running and deploysOf, then `git show` from the app's bare repo.
  const setup = (app: string) => {
    const dir = mkdtempSync(join(tmpdir(), "run-plan-"));
    const registryPath = join(dir, "apps.yaml");
    writeFileSync(registryPath, "apps:\n  - { name: notes, repo: local/notes, owner: a, description: d }\n  - { name: quiet, repo: local/quiet, owner: a, description: d }\n");
    const gitDir = join(dir, "git");
    const work = join(dir, "work");
    const g = (...a: string[]) => spawnSync("git", a, { cwd: work, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    mkdirSync(work);
    g("init", "-q", "-b", "main");
    writeFileSync(join(work, "package.json"), JSON.stringify({ scripts: { seed: "node seed.js" } }));
    writeFileSync(join(work, "compose.yaml"), "services:\n  app:\n    image: x\n");
    g("add", "."); g("commit", "-q", "-m", "seed");
    g("clone", "-q", "--bare", work, join(gitDir, `${app}.git`));
    const sha = String(g("rev-parse", "HEAD").stdout ?? "").trim();
    // The deploy engine reads the running app's services from its platform compose file.
    mkdirSync(join(dir, ".platform", app), { recursive: true });
    writeFileSync(join(dir, ".platform", app, "compose.sandboxed.json"), JSON.stringify({ services: { app: { image: "x" } } }));
    const p = createPlatform(
      { registryPath, modulesRegistryPath: join(dir, "apps.modules.yaml"), appsData: dir, secretsDir: dir, hostSecretsDir: dir, identityKeyFile: join(dir, "missing.pem"), identityKeysHostFile: join(dir, "keys.json"), dbPath: join(dir, "state.sqlite"), urlBase: "", edgeDir: dir, healthImage: "none", git: { appsData: dir, gitDir } },
      { warn: () => {}, info: () => {} },
    );
    return { p, sha };
  };
  const deploy = (p: ReturnType<typeof createPlatform>, app: string, s: string, by: string) => p.store.addDeploy({ app, sha: s, images_json: "[]", by, at: 1, status: "healthy", detail: "" });
  const hex = (c: string) => c.repeat(40);

  it("plans the healthy running commit, and never the revision the post-deploy watch rolled back from", async () => {
    const { p, sha: good } = setup("notes");
    // The good commit's healthy deploy is in the bare repo, so the plan's git read answers for it.
    deploy(p, "notes", good, "auto-deploy");
    p.store.setRunning("notes", good);
    expect(await p.runPlan(p.find("notes"), "seed")).toMatchObject({ sha: good, service: "app", command: "node seed.js" });

    // A bad commit deployed healthy and then failed its probes; the watch rolled back to the good one.
    const badId = deploy(p, "notes", hex("b"), "auto-deploy");
    p.store.setRunning("notes", hex("b"));
    p.store.markRolledBack(badId, "50 probes; rolled back by the post-deploy watch");
    p.store.setRunning("notes", good);
    p.store.addDeploy({ app: "notes", sha: good, images_json: "[]", by: "watch-rollback", at: 2, status: "healthy", detail: "" });
    expect(await p.runPlan(p.find("notes"), "seed")).toMatchObject({ sha: good });
  });

  it("refuses when the running commit's newest deploy is failed (a rollback that could not stop it)", async () => {
    const { p } = setup("quiet");
    const bad = hex("c");
    // A previous healthy row for the bad commit, then the newest row a failed watch rollback: `store.deployed` answers the older
    // healthy one (the running sha matches), naming the revision that just failed its probes. app_run must not plan against it.
    p.store.addDeploy({ app: "quiet", sha: bad, images_json: "[]", by: "auto-deploy", at: 1, status: "healthy", detail: "" });
    p.store.setRunning("quiet", bad);
    p.store.addDeploy({ app: "quiet", sha: bad, images_json: "[]", by: "watch-rollback", at: 2, status: "failed", detail: "rollback could not start" });
    // `store.deployed` does not look at the newest row here: it falls back to the first healthy one it finds, which is this failed commit's own row.
    expect(p.store.deployed("quiet")).toMatchObject({ sha: bad });
    await expect(p.runPlan(p.find("quiet"), "seed")).rejects.toThrow(/isn't running a healthy deploy \(its newest deploy of cccccccc is failed\)/);
  });

  it("refuses a running commit whose newest deploy was disqualified", async () => {
    const { p } = setup("quiet");
    const bad = hex("d");
    const id = deploy(p, "quiet", bad, "auto-deploy");
    p.store.setRunning("quiet", bad);
    p.store.disqualify(id, "would not answer with the platform's sign-in");
    await expect(p.runPlan(p.find("quiet"), "seed")).rejects.toThrow(/isn't running a healthy deploy \(its newest deploy of dddddddd is disqualified\)/);
  });

  it("refuses at execution time the revision a probe failure disqualified while the card waited", async () => {
    const { p, sha: good } = setup("notes");
    const id = deploy(p, "notes", good, "auto-deploy");
    p.store.setRunning("notes", good);
    // The card was planned while the revision was healthy; the post-deploy watch then disqualified it while it stayed running.
    expect(await p.runPlan(p.find("notes"), "seed")).toMatchObject({ sha: good });
    p.store.disqualify(id, "failed its probes after the plan");
    // engine.run rechecks under its lock before any docker call, so the script never runs against the failed revision.
    await expect(p.engine.run(p.find("notes"), { script: "seed", service: "app", sha: good, timeoutMs: 1000, check: () => p.assertRunTarget(p.find("notes"), good) }))
      .rejects.toThrow(/isn't running a healthy deploy \(its newest deploy of .* is disqualified\)/);
  });

  it("refuses when nothing is running at all", async () => {
    const { p } = setup("quiet");
    await expect(p.runPlan(p.find("quiet"), "seed")).rejects.toThrow(/not deployed/);
  });
});

describe("engine.run", () => {
  it("runs npm run <script> in the deployed service with a timeout, and reports a failure with its output", async () => {
    const calls: { args: string[]; o?: { timeout?: number } }[] = [];
    const src = mkdtempSync(`${tmpdir()}/src-`);
    writeFileSync(`${src}/compose.yaml`, "services:\n  app:\n    image: x\n");
    let fail = false;
    const engine = createEngine({
      store: openStore(":memory:"),
      appsData: mkdtempSync(`${tmpdir()}/apps-`),
      secretsDir: "/none",
      hostSecretsDir: "/none",
      identityKeysHostFile: "/none/keys.json", tailnetNode: () => true,
      exec: async (args, o) => {
        calls.push({ args, o });
        if (args.includes("config")) return '{"services":{"app":{"image":"x"}}}';
        if (args.includes("exec") && fail) throw Object.assign(new Error("docker compose -p failed: boom"), { stdout: "partial\n", killed: false });
        return args.includes("exec") ? "seeded 3 rows\n" : "";
      },
      checkout: async () => ({ sha: "v1", dir: src }),
      probe: async () => ({ ok: true, ms: 1 }),
    });
    await engine.deploy(app, { by: "t" });
    expect(await engine.run(app, { script: "seed:backfill", service: "", sha: "v1", timeoutMs: 600_000 })).toEqual({ ok: true, timed_out: false, output: "seeded 3 rows\n" });
    const ex = calls.find((c) => c.args.includes("exec"))!;
    expect(ex.args.slice(-10)).toEqual(["-e", "npm_config_update_notifier=false", "app", "timeout", "-k", "10", "600", "npm", "run", "seed:backfill"]);
    expect(ex.args.slice(0, 3)).toEqual(["compose", "-p", "app-demo"]);
    expect(ex.o?.timeout).toBe(630_000);
    // The caller's recheck runs under the lock right before the script; a refusal there means no docker exec at all.
    const before = calls.filter((c) => c.args.includes("exec")).length;
    await expect(engine.run(app, { script: "seed:backfill", service: "app", sha: "v1", timeoutMs: 1000, check: () => { throw new Error("revision disqualified"); } })).rejects.toThrow(/revision disqualified/);
    expect(calls.filter((c) => c.args.includes("exec")).length).toBe(before);
    fail = true;
    expect(await engine.run(app, { script: "seed:backfill", service: "app", sha: "v1", timeoutMs: 1000 })).toMatchObject({ ok: false, output: expect.stringContaining("partial") });
    await expect(engine.run(app, { script: "seed:backfill", service: "app", sha: "v0", timeoutMs: 1000 })).rejects.toThrow(/not the approved v0/);
  });
});
