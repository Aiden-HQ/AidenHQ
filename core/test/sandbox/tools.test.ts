import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

// The box's read tools in real Docker: the real `gh` wrapper over the real gh release against a stand-in kernel (POST /git-token)
// and a stand-in GitHub (https, as api.github.com), and the pinned Chrome reading a page a script renders. The container runs as
// a plain uid, as a box does; its run log and home are scanned for the token.
const ROOT = join(import.meta.dir, "..", "..", "..");
const IMAGE = "aidenhq-tools-fake:test";
const SBX = "sbx-token-0123456789abcdef";
const out = mkdtempSync(join(tmpdir(), "tools-test-"));

const Results = z.object({
  results: z.record(z.string(), z.object({ code: z.number(), out: z.string() })),
  asked: z.array(z.object({ repo: z.string(), auth: z.string().nullable() })),
  seen: z.array(z.object({ method: z.string(), path: z.string(), auth: z.string().nullable() })),
});
let got: z.infer<typeof Results>;

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const tokenOf = (repo: string) => `ghs_${repo.replace("/", "_")}_0123456789abcdef`;

beforeAll(() => {
  const built = spawnSync("docker", ["build", "-q", "-f", join(ROOT, "core/test/sandbox/fake/tools.Dockerfile"), "-t", IMAGE, ROOT], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(`the tools image did not build: ${built.stderr}`);
  chmodSync(out, 0o777);
  // api.github.com and github.com are this container's own https server (port 443 needs no root); Chrome's sandbox needs user namespaces.
  const r = spawnSync(
    "docker",
    ["run", "--rm", "--user", "1000:1000", "--add-host", "api.github.com:127.0.0.1", "--add-host", "github.com:127.0.0.1", "--sysctl", "net.ipv4.ip_unprivileged_port_start=0", "--security-opt", "seccomp=unconfined", "--shm-size", "1g", "-v", `${out}:/aidenhq-out`, "-v", `${join(ROOT, "core/test/sandbox/fake/tools-world.ts")}:/tools-world.ts:ro`, "--entrypoint", "bun", IMAGE, "/tools-world.ts"],
    { encoding: "utf8", timeout: 240_000 },
  );
  if (r.status !== 0) throw new Error(`the tools world failed: ${r.stdout}${r.stderr}`);
  got = Results.parse(JSON.parse(readFileSync(join(out, "results.json"), "utf8")));
}, 600_000);

afterAll(() => rmSync(out, { recursive: true, force: true }));

const res = (name: string) => {
  const r = got.results[name];
  if (!r) throw new Error(`no result for ${name}`);
  return r;
};

test("gh api works with a token the kernel narrowed to the repo the call names", () => {
  expect(res("api").code).toBe(0);
  expect(JSON.parse(res("api").out)).toEqual({ number: 1, title: "a fake pull request" });
  // The repo in the api path wins over GH_REPO, and has its own token.
  expect(JSON.parse(res("named").out)).toEqual({ number: 2, title: "a fake pull request" });
  expect(res("noRepo").code).toBe(0);
  // The kernel was asked with the box's sandbox token, for exactly the repo each call reads.
  expect(new Set(got.asked.map((a) => a.auth))).toEqual(new Set([`Bearer ${SBX}`]));
  expect([...new Set(got.asked.map((a) => a.repo))]).toEqual(["acme/app", "acme/lib", "evil/x", "acme/other"]);
  // A self-contained flag (`--json=name`) does not hide the repo word after it.
  expect(got.asked.at(-1)?.repo).toBe("acme/other");
  // GitHub saw each read with that repo's token.
  expect(got.seen.filter((s) => s.path === "/repos/acme/lib/pulls/2").map((s) => s.auth)).toEqual([`token ${tokenOf("acme/lib")}`]);
});

test("a repo the kernel refuses stops the call with the kernel's words; a write needs a token it does not hold", () => {
  expect(res("outside").code).not.toBe(0);
  expect(res("outside").out).toContain("evil/x is not a repository this session may reach");
  expect(got.seen.some((s) => s.path.startsWith("/repos/evil"))).toBe(false);
  // The read token on a write: GitHub's refusal, nothing more.
  expect(res("write").code).not.toBe(0);
  expect(res("write").out).toContain("Resource not accessible by integration");
});

test("the token reaches neither the run log, nor gh auth, nor a file", () => {
  const tokens = [...new Set(got.asked.filter((a) => a.repo.startsWith("acme/")).map((a) => tokenOf(a.repo)))];
  expect(tokens.length).toBeGreaterThan(1);
  // gh's own debug output (--verbose, GH_DEBUG=api) shows its requests: the token is not in it.
  expect(res("verbose").out).toContain("Authorization");
  expect(res("debug").out).toContain("api.github.com");
  // `gh auth` runs with no token, so it cannot print one.
  for (const name of ["authToken", "authStatus"]) for (const t of tokens) expect(res(name).out).not.toContain(t);
  // Everything the box wrote (the world's own results.json holds what the stand-ins saw, tokens included).
  for (const f of files(out).filter((f) => !f.endsWith("/results.json"))) {
    if (statSync(f).size > 5_000_000) continue;
    const text = readFileSync(f, "utf8");
    for (const t of tokens) expect([f.slice(out.length), text.includes(t)]).toEqual([f.slice(out.length), false]);
  }
  // The log really holds the commands' output.
  expect(readFileSync(join(out, "harness.log"), "utf8")).toContain("a fake pull request");
});

test("a headless browser reads a page a script renders", () => {
  expect(res("browser").code).toBe(0);
  expect(res("browser").out).toContain("rendered by script");
});

test("the test image's Chrome and gh pins are the computer image's", () => {
  const image = readFileSync(join(ROOT, "core/image/Dockerfile"), "utf8");
  const fake = readFileSync(join(ROOT, "core/test/sandbox/fake/tools.Dockerfile"), "utf8");
  for (const pin of [...fake.matchAll(/sum=([0-9a-f]{64})/g)].map((m) => m[1] ?? "")) expect(image).toContain(pin);
  for (const v of ["chrome-for-testing-public/158.0.8127.107/", "gh_2.105.0_linux"]) expect([v, image.includes(v)]).toEqual([v, true]);
});
