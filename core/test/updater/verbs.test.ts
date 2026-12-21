// The owner's root verbs (`backup`, `restore`, `restore-dump`) run through the real entry, `ownerVerb`, over temp folders and a fake
// Docker: the tool containers' shell scripts (the repository snapshot and restore) run here for real, on sh and git.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerVerb, fileStore, masterKeyFile, withLock, type Paths } from "../../src/updater/index.ts";
import { h, manifest, PREVIOUS, state } from "./world.ts";
import { bundleOf, fakeVerify } from "./signed-world.ts";

type Exec = NonNullable<NonNullable<Parameters<typeof ownerVerb>[2]>["exec"]>;
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// No developer or system git config: the same environment for every process here.
const isolated = () => ({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const git = (dir: string, ...a: string[]) => {
  // The test's own git calls never see the ownership override: only the verbs' tool scripts do.
  const mine: Record<string, string | undefined> = isolated();
  delete mine.GIT_TEST_ASSUME_DIFFERENT_OWNER;
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...a], { stderr: "pipe", stdout: "pipe", env: mine });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const refs = (dir: string) => git(dir, "for-each-ref", "--format=%(refname) %(objectname)");
function seed(repos: string, name: string, commits: number) {
  const bare = join(repos, `${name}.git`);
  mkdirSync(repos, { recursive: true });
  git(repos, "init", "-q", "--bare", "-b", "main", bare);
  const work = mkdtempSync(join(tmpdir(), "work-"));
  git(work, "init", "-q", "-b", "main");
  for (let i = 0; i < commits; i++) {
    writeFileSync(join(work, "f"), String(i));
    git(work, "add", "f");
    git(work, "commit", "-q", "-m", `c${i}`);
  }
  git(work, "push", "-q", bare, "main");
  rmSync(work, { recursive: true });
  return bare;
}

const KEY = Buffer.alloc(32, 7).toString("base64");
const OWN = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;

/** Docker as the verbs drive it: tool containers run their scripts here (mounts mapped to temp folders), the dump tool writes a
 *  table of contents, and the kernel's one-offs answer with wraps (or, for a release from before them, exit 2). */
function world(o: { running?: Parameters<typeof state>[0]; noWraps?: boolean; secret?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "verbs-"));
  roots.push(root);
  const paths: Paths = { opt: join(root, "opt"), data: join(root, "data"), secrets: join(root, "data/secrets"), dumps: join(root, "data/dumps"), run: join(root, "run") };
  for (const d of Object.values(paths)) mkdirSync(d, { recursive: true });
  writeFileSync(masterKeyFile(paths), `${KEY}\n`);
  const dir = join(root, "state");
  mkdirSync(dir);
  const store = fileStore(dir);
  const calls: string[] = [];
  // Each key-wraps one-off: its argv, the stdin it was given and what sat in the kernel's folder while it ran.
  let enrolled = false;
  const wraps: { argv: string[]; stdin: string | undefined; files: string }[] = [];
  const exec: Exec = async (argv, x = {}) => {
    const line = argv.join(" ");
    calls.push(line);
    const ok = (out = "") => ({ code: 0, out, err: "" });
    // Not a host with AppArmor or a mounted vault: nothing under /etc is written.
    if (argv[0] === "mountpoint" || argv[0] === "apparmor_parser") return { code: 1, out: "", err: "" };
    const out = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : undefined;
    if (argv.includes("secret") && out) return (writeFileSync(out, "s"), ok());
    if (argv.includes("key-wraps")) {
      const kdir = join(paths.run, "updater");
      wraps.push({ argv, stdin: x.stdin, files: (existsSync(kdir) ? readdirSync(kdir) : []).map((f) => readFileSync(join(kdir, f), "utf8")).join("") });
      if (o.noWraps) return { code: 2, out: "", err: "usage" };
    }
    // An owner with a password: the export asks for it, enrolling takes it on stdin, and only the right secret opens a backup's wraps.
    if (o.secret !== undefined && argv.includes("key-wraps") && out) {
      if (argv.includes("--open")) return (writeFileSync(out, JSON.stringify(x.stdin === o.secret ? { wrap: { kind: "server" } } : {})), ok());
      const wrapped = { stamp: "s", wraps: [{ kind: "password" }], file: { v: 1, dump: argv[argv.indexOf("--dump") + 1] } };
      if (argv.includes("--enrol") && x.stdin === o.secret) enrolled = true;
      const done = argv.includes("--enrol") ? (x.stdin === o.secret ? wrapped : { need: "wrong-password" }) : enrolled ? wrapped : { need: "password" };
      return (writeFileSync(out, JSON.stringify(done)), ok());
    }
    if (argv.includes("key-wraps") && out) {
      writeFileSync(out, JSON.stringify({ stamp: "s", wraps: [{ kind: "password" }], ...(argv.includes("--dump") ? { file: { v: 1, dump: argv[argv.indexOf("--dump") + 1] } } : {}) }));
      return ok();
    }
    if (argv[1] === "compose" && argv.includes("ps") && argv.includes("-q")) return ok("pg1\n");
    if (argv[1] === "inspect") return ok(JSON.stringify([{ Image: "pg:1", Config: { Env: [] } }]));
    if (argv.includes("exec") && line.includes("pg_dumpall")) return ok("");
    if (argv.includes("exec") && line.includes("pg_shdepend")) return ok("[]");
    if (argv[1] === "run") {
      const mounts = argv.flatMap((a, i) => (argv[i - 1] === "-v" ? [a.split(":")] : [])) as [string, string][];
      const script = argv[argv.indexOf("-c") + 1] ?? "";
      const gen = mounts.find((m) => m[1] === "/gen")?.[0];
      if (script.includes("pg_dump -Fd") && gen) {
        mkdirSync(join(gen, "db"), { recursive: true });
        writeFileSync(join(gen, "db", "toc.dat"), "toc");
        writeFileSync(join(gen, "db", "1.dat"), "rows");
      }
      if (script.includes("--mirror") || script.includes(".restore-stage")) {
        const args = argv.slice(argv.indexOf("sh", argv.indexOf("-c")) + 1).map((a) => {
          const m = mounts.find(([, c]) => a === c || a.startsWith(`${c}/`) || (c.startsWith("/in/") && a === c));
          return m ? (m[1].startsWith("/in/") ? m[0] : a.replace(m[1], m[0])) : /^\d+:\d+$/.test(a) ? OWN : a;
        });
        const r = Bun.spawnSync(["sh", "-c", script, "sh", ...args], { stderr: "pipe", stdout: "pipe", env: isolated() });
        return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
      }
    }
    return ok();
  };
  const running = o.running ?? "good";
  writeFileSync(join(dir, "state.json"), JSON.stringify(state(running, { to: PREVIOUS, from: running === "good" || running === "pulled" ? null : PREVIOUS, ...(running === "good" ? { settled: true } : {}) })));
  const repos = join(paths.data, "kernel", "codehost-local");
  // The board answers ready on its loopback route; anything else on the network (GitHub) answers what `net` says, else not found.
  const verb = async (cmd: string, args: string[] = [], net: (url: string) => Response | undefined = () => undefined, stdin?: string | Uint8Array, lockWait?: number) => {
    const lines: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("127.0.0.1:3121/ready")) return new Response(`aidenhq-ready ${PREVIOUS.release} install`);
      // The distro's files are served as signature bundles: `net` answers for the plain file, whose text the bundle carries.
      if (!url.endsWith(".sigstore.json")) return net(url) ?? new Response("", { status: 404 });
      const plain = net(url.slice(0, -".sigstore.json".length));
      return plain?.ok ? new Response(bundleOf(url.split("/").at(-1)?.replace(/\.sigstore\.json$/, "") ?? "", await plain.text())) : new Response("", { status: 404 });
    }) as typeof globalThis.fetch;
    const [log, err] = [console.log, console.error];
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      return { code: await ownerVerb(cmd, args, { paths, dir, exec, verify: fakeVerify, say: () => undefined, ...(stdin !== undefined ? { stdin: (async function* () { yield typeof stdin === "string" ? new TextEncoder().encode(stdin) : stdin; })() } : {}), ...(lockWait !== undefined ? { lockWaitMs: lockWait } : {}) }), text: lines.join("\n") };
    } finally {
      globalThis.fetch = real;
      [console.log, console.error] = [log, err];
    }
  };
  return { root, paths, dir, store, calls, wraps, repos, verb, backup: join(paths.dumps, "backup") };
}

const finished = (w: ReturnType<typeof world>) => readdirSync(w.backup).filter((f) => f.startsWith("gen-"));

test("a backup is one folder: the dump, the owner's key wraps and the local repositories, paired with the dump they were made with", async () => {
  const w = world();
  seed(w.repos, ".instance", 3);
  const r = await w.verb("backup");
  expect(r.code).toBe(0);
  const [gen] = finished(w);
  const files = readdirSync(join(w.backup, gen ?? "")).sort();
  expect(files).toEqual(["codehost-local.tar", "codehost-local.tar.for", "db", "key-wraps.json", "release.json", "roles.sql"]);
  const rec = JSON.parse(readFileSync(join(w.backup, gen ?? "", "release.json"), "utf8"));
  expect(readFileSync(join(w.backup, gen ?? "", "codehost-local.tar.for"), "utf8").split(" ")[0]).toBe(rec.sha256);
  expect(JSON.parse(readFileSync(join(w.backup, gen ?? "", "key-wraps.json"), "utf8"))).toMatchObject({ dump: rec.sha256 });
  // The password never goes in argv, and the master key stays on this server.
  expect(w.calls.every((c) => !c.includes(KEY))).toBe(true);
  expect(r.text).toContain("copy it whole");
});

test("a backup from a kernel without key wraps is made as before and says to keep this server's master key", async () => {
  const w = world({ noWraps: true });
  const r = await w.verb("backup");
  expect(r.code).toBe(0);
  expect(readdirSync(join(w.backup, finished(w)[0] ?? ""))).not.toContain("key-wraps.json");
  expect(r.text).toContain("predates password-opened backups");
});

test("a backup refuses when nothing is settled, a rollback failed, the release never started or the master key is missing", async () => {
  expect((await world({ running: "pulled" }).verb("backup")).text).toContain("nothing to back up");
  expect((await world({ running: "failed_hard" }).verb("backup")).text).toContain("the last rollback failed");
  expect((await world({ running: "failed_forward" }).verb("backup")).text).toContain("never started");
  const w = world();
  rmSync(masterKeyFile(w.paths));
  const r = await w.verb("backup");
  expect([r.code, r.text]).toEqual([1, expect.stringContaining("there is no master key")]);
  expect(existsSync(w.backup)).toBe(false);
});

/** A backup of a server that keeps repositories, and a clean server on the same release holding the same master key. */
async function pair(commits = 3) {
  const src = world();
  const bare = seed(src.repos, ".instance", commits);
  expect((await src.verb("backup")).code).toBe(0);
  const dst = world();
  const mine = seed(dst.repos, ".instance", 1);
  const gen = join(src.backup, finished(src)[0] ?? "");
  return { src, dst, bare, mine, gen, folder: src.backup };
}

test("a restore brings back the repositories whole, every ref with its objects, and restores the dump", async () => {
  const { dst, bare, folder } = await pair();
  // The destination's own manifest of the same release (it differs from the source's): the adopted record must name it.
  const mine = { ...PREVIOUS, notes: ["the destination's manifest"] };
  writeFileSync(join(dst.dir, "state.json"), JSON.stringify(state("good", { to: mine, from: null, settled: true })));
  const r = await dst.verb("restore", [folder]);
  expect([r.code, r.text]).toEqual([0, expect.any(String)]);
  const back = join(dst.repos, ".instance.git");
  git(back, "fsck", "--connectivity-only", "--no-dangling");
  expect(refs(back)).toBe(refs(bare));
  expect(git(back, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(dst.calls.some((c) => c.includes("pg_restore"))).toBe(true);
  expect(r.text).toContain("the board is up");
  // The backup's dump becomes this server's own rollback dump, recorded as the release that runs it.
  const kept = readdirSync(dst.paths.dumps).filter((f) => f.startsWith("gen-"));
  expect(kept.length).toBe(1);
  expect(JSON.parse(readFileSync(join(dst.paths.dumps, kept[0] ?? "", "release.json"), "utf8")).from).toMatchObject({ release: PREVIOUS.release, notes: ["the destination's manifest"] });
});

test("a restore refuses an archive made with another dump, before anything stops", async () => {
  const { dst, gen, folder } = await pair();
  writeFileSync(join(gen, "codehost-local.tar.for"), `${h("0")} ${h("1")}\n`);
  const r = await dst.verb("restore", [folder]);
  expect(r.code).toBe(1);
  expect(r.text).toContain("was not made with this dump");
  expect(dst.calls.some((c) => c.includes("pg_restore") || c.includes("docker stop"))).toBe(false);
});

test("a damaged archive restores nothing and leaves the repositories already there", async () => {
  const { dst, mine, gen, folder } = await pair();
  const before = refs(mine);
  const unpacked = join(dst.root, "unpacked");
  mkdirSync(unpacked);
  const tar = join(gen, "codehost-local.tar");
  Bun.spawnSync(["tar", "-xf", tar, "-C", unpacked]);
  // A ref naming an object that is not there; the pairing line is made again, so only the archive's own check can refuse it.
  writeFileSync(join(unpacked, ".instance.git", "refs", "heads", "main"), `${"0".repeat(39)}1\n`);
  rmSync(join(unpacked, ".instance.git", "packed-refs"), { force: true });
  Bun.spawnSync(["tar", "-cf", tar, "-C", unpacked, "."]);
  const rec = JSON.parse(readFileSync(join(gen, "release.json"), "utf8"));
  writeFileSync(join(gen, "codehost-local.tar.for"), `${rec.sha256} ${new Bun.CryptoHasher("sha256").update(readFileSync(tar)).digest("hex")}\n`);
  const r = await dst.verb("restore", [folder]);
  expect(r.code).toBe(1);
  expect(refs(mine)).toBe(before);
  expect(dst.calls.some((c) => c.includes("pg_restore -j"))).toBe(false);
});

test("a backup reads repositories another user owns (the kernel's, as root runs it)", async () => {
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  try {
    const { dst, bare, folder } = await pair(2);
    delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    expect((await dst.verb("restore", [folder])).code).toBe(0);
    expect(refs(join(dst.repos, ".instance.git"))).toBe(refs(bare));
  } finally {
    delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
  }
});

test("a restore onto another release, or with another master key and no password, is refused before anything changes", async () => {
  const { dst, folder } = await pair();
  writeFileSync(join(dst.dir, "state.json"), JSON.stringify(state("good", { to: manifest({ release: "core-2026.12.30" }), from: null, settled: true })));
  const other = await dst.verb("restore", [folder]);
  expect([other.code, other.text]).toEqual([1, expect.stringContaining(`the dump is ${PREVIOUS.release}'s database, and this server runs core-2026.12.30`)]);
  expect(other.text).toContain("aidenhq-updater install --release");
  const { dst: clean, folder: f2 } = await pair();
  writeFileSync(masterKeyFile(clean.paths), `${Buffer.alloc(32, 9).toString("base64")}\n`);
  rmSync(join(f2, finished({ backup: f2 } as never)[0] ?? "", "key-wraps.json"));
  const nokey = await clean.verb("restore", [f2]);
  expect(nokey.code).toBe(1);
  expect(nokey.text).toContain("has no key-wraps.json");
  expect(clean.calls.some((c) => c.includes("pg_restore -j"))).toBe(false);
});

test("a dev build's dump is restored by installing its base release and building its commit again", async () => {
  const { dst, gen, folder } = await pair();
  const DEV = h("a", 40);
  const rec = JSON.parse(readFileSync(join(gen, "release.json"), "utf8"));
  writeFileSync(join(gen, "release.json"), JSON.stringify({ ...rec, from: { ...PREVIOUS, release: `dev-${DEV.slice(0, 12)}`, kernel: DEV, base: PREVIOUS.release } }));
  const r = await dst.verb("restore", [folder], (url) => (url.endsWith("stable.json") ? Response.json({ newest: PREVIOUS.release, stops: [] }) : url.includes("releases/") ? new Response(JSON.stringify(PREVIOUS)) : undefined));
  expect(r.code).toBe(1);
  expect(r.text).toContain(`aidenhq-updater install --release ${PREVIOUS.release}\`, then the newest updater`);
  expect(r.text).toContain(`aidenhq-updater update --build ${DEV}`);
});

test("restore-dump leaves an unfinished update to resume by itself", async () => {
  const w = world({ running: "pulled" });
  const r = await w.verb("restore-dump");
  expect([r.code, r.text]).toEqual([1, expect.stringContaining("is unfinished (pulled): it resumes by itself")]);
});

// A person's command typed while a settings push or a minute loop holds the lock waits its turn, then runs.
test("a verb typed while the lock is held waits for its holder and then runs", async () => {
  const w = world();
  let free!: () => void;
  let taken!: () => void;
  const ready = new Promise<void>((r) => (taken = r));
  const holder = withLock(w.dir, async () => {
    taken();
    await new Promise<void>((r) => (free = r));
  });
  await ready;
  const waiting = w.verb("backup");
  free();
  await holder;
  expect((await waiting).code).toBe(0);
  expect(finished(w).length).toBe(1);
});

test("a dev build's base the distro no longer publishes gives way to the newest required stop the commit contains", async () => {
  const { dst, gen, folder } = await pair();
  const DEV = h("a", 40);
  const STOP = "core-2026.12.10";
  const rec = JSON.parse(readFileSync(join(gen, "release.json"), "utf8"));
  writeFileSync(join(gen, "release.json"), JSON.stringify({ ...rec, from: { ...PREVIOUS, release: `dev-${DEV.slice(0, 12)}`, kernel: DEV, base: PREVIOUS.release } }));
  const net = (url: string) => {
    if (url.endsWith("stable.json")) return Response.json({ newest: PREVIOUS.release, stops: [STOP] });
    if (url.includes(STOP)) return new Response(JSON.stringify({ ...PREVIOUS, release: STOP, kernel: h("1", 40) }));
    if (url.includes("/compare/")) return Response.json({ status: "ahead" });
    return undefined;
  };
  const r = await dst.verb("restore", [folder], net);
  expect(r.code).toBe(1);
  expect(r.text).toContain(`aidenhq-updater install --release ${STOP}\`, then the newest updater`);
  const none = await dst.verb("restore", [folder], (url) => (url.endsWith("stable.json") ? Response.json({ newest: PREVIOUS.release, stops: [] }) : undefined));
  expect(none.text).toContain("is no longer published, and no required stop is in that commit");
});

// The owner's password goes to the kernel one-off on stdin only: never argv, never a file, never left in the kernel's folder.
test("backup --password-stdin enrols the owner from the password on stdin and carries it nowhere else", async () => {
  const w = world({ secret: "the password" });
  const r = await w.verb("backup", ["--password-stdin"], undefined, "the password");
  expect([r.code, r.text]).toEqual([0, expect.any(String)]);
  const enrol = w.wraps.find((c) => c.argv.includes("--enrol"));
  expect(enrol?.stdin).toBe("the password");
  expect(w.wraps.length).toBe(3);
  for (const c of w.wraps) {
    expect(c.argv.join(" ")).not.toContain("the password");
    expect(c.files).not.toContain("the password");
  }
  expect(w.calls.every((c) => !c.includes("the password"))).toBe(true);
  expect(readdirSync(join(w.paths.run, "updater")).filter((f) => f.startsWith("key-wraps"))).toEqual([]);
  expect(JSON.parse(readFileSync(join(w.backup, finished(w)[0] ?? "", "key-wraps.json"), "utf8"))).toMatchObject({ v: 1 });
});

test("a wrong password writes no backup; without --password-stdin and no terminal it asks for the pipe", async () => {
  const w = world({ secret: "the password" });
  const wrong = await w.verb("backup", ["--password-stdin"], undefined, "wrong");
  expect([wrong.code, wrong.text]).toEqual([1, expect.stringContaining("that is not the owner's password")]);
  expect(existsSync(w.backup)).toBe(false);
  const noTerminal = await w.verb("backup");
  expect([noTerminal.code, noTerminal.text]).toEqual([1, expect.stringContaining("pipe it with --password-stdin")]);
  expect(existsSync(w.backup)).toBe(false);
});

test("--password-stdin reads stdin raw to EOF, keeps a newline inside the password, and refuses one too long or not UTF-8", async () => {
  const asked = async (input: Uint8Array | string) => {
    const w = world({ secret: "ignored" });
    const r = await w.verb("backup", ["--password-stdin"], undefined, input);
    return { r, stdin: w.wraps.find((c) => c.argv.includes("--enrol"))?.stdin };
  };
  for (const same of ["line one\nline two\n", " spaced ", "\ufeffwith a byte-order mark"]) expect((await asked(same)).stdin).toBe(same);
  for (const long of ["x".repeat(129), "x".repeat(600)]) {
    const { r, stdin } = await asked(long);
    expect([r.code, r.text, stdin]).toEqual([1, expect.stringContaining("longer than 128"), undefined]);
  }
  const bad = await asked(new Uint8Array([0xff, 0xfe]));
  expect([bad.r.code, bad.stdin]).toEqual([1, undefined]);
});

/** A backup of an owner with a password, and a clean server on the same release with another master key: only the password opens it. */
async function pairWithOtherKey(secret: string) {
  const src = world({ secret });
  expect((await src.verb("backup", ["--password-stdin"], undefined, secret)).code).toBe(0);
  const dst = world({ secret });
  writeFileSync(masterKeyFile(dst.paths), `${Buffer.alloc(32, 9).toString("base64")}\n`);
  return { dst, folder: src.backup };
}

test("restore --password-stdin opens the backup's wraps with the password, wraps the data key under this server's key, then goes on", async () => {
  const { dst, folder } = await pairWithOtherKey("CODE");
  const r = await dst.verb("restore", ["--password-stdin", folder], undefined, "CODE");
  expect([r.code, r.text]).toEqual([0, expect.any(String)]);
  const open = dst.wraps.find((c) => c.argv.includes("--open"));
  // Needs no database, so a refused restore starts no service; the secret is on stdin, and its copy of the wraps is gone after.
  expect(open?.argv).toContain("--no-deps");
  expect(open?.stdin).toBe("CODE");
  expect(dst.wraps.every((c) => !c.argv.join(" ").includes("CODE") && !c.files.includes("CODE"))).toBe(true);
  const server = dst.wraps.find((c) => c.argv.includes("--server"));
  expect(server?.stdin).toBe('{"kind":"server"}');
  // The server wrap comes after the database is restored, never before.
  const at = (re: RegExp) => dst.calls.findIndex((c) => re.test(c));
  expect(at(/pg_restore/)).toBeGreaterThan(-1);
  expect(at(/key-wraps --server/)).toBeGreaterThan(at(/pg_restore/));
  expect(readdirSync(join(dst.paths.run, "updater")).filter((f) => f.startsWith("wraps-") || f.startsWith("key-wraps"))).toEqual([]);
});

test("a password that does not open the backup changes nothing", async () => {
  const { dst, folder } = await pairWithOtherKey("CODE");
  const r = await dst.verb("restore", ["--password-stdin", folder], undefined, "wrong");
  expect([r.code, r.text]).toEqual([1, expect.stringContaining("does not open this backup: nothing was changed")]);
  expect(dst.calls.some((c) => c.includes("pg_restore") || c.includes("docker stop"))).toBe(false);
  expect(dst.wraps.some((c) => c.argv.includes("--server"))).toBe(false);
});

test("a verb that waits longer than the lock wait gives up as busy", async () => {
  const w = world();
  let free!: () => void;
  let taken!: () => void;
  const ready = new Promise<void>((r) => (taken = r));
  const holder = withLock(w.dir, async () => {
    taken();
    await new Promise<void>((r) => (free = r));
  });
  await ready;
  const r = await w.verb("backup", [], undefined, undefined, 0);
  free();
  await holder;
  expect([r.code, r.text]).toEqual([1, expect.stringContaining("is running")]);
  expect(existsSync(w.backup)).toBe(false);
});
