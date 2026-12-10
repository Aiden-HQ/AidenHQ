// Runs inside core/test/sandbox/fake/tools.Dockerfile: a stand-in kernel (POST /git-token) and a stand-in GitHub (https on 443 as
// api.github.com and github.com, its certificate trusted through SSL_CERT_FILE), then the box's `gh` wrapper and `chromium` against
// them. Every command's output goes to the run log (/aidenhq-out/harness.log) as a harness's would; the answers go to results.json.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";

const OUT = "/aidenhq-out";
const SBX = "sbx-token-0123456789abcdef";
const HOME = `${OUT}/home`;
mkdirSync(HOME, { recursive: true });
const tokenFor = (repo: string) => `ghs_${repo.replace("/", "_")}_0123456789abcdef`;
const log = (s: string) => appendFileSync(`${OUT}/harness.log`, s.endsWith("\n") ? s : `${s}\n`);

const asked: { repo: string; auth: string | null }[] = [];
const kernel = Bun.serve({
  port: 8200,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/git-token") return new Response("no", { status: 404 });
    if (req.headers.get("authorization") !== `Bearer ${SBX}`) return new Response("unauthorized", { status: 401 });
    const body = (await req.json()) as { repo?: string };
    asked.push({ repo: String(body.repo), auth: req.headers.get("authorization") });
    if (!/^acme\//.test(String(body.repo))) return new Response(`${body.repo} is not one of the repositories agents work on`, { status: 403 });
    return Response.json({ token: tokenFor(String(body.repo)), expiresAt: "2030-01-01T00:00:00Z" });
  },
});

// A self-signed certificate for the two GitHub names.
const sh = (cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
};
sh(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=api.github.com", "-addext", "subjectAltName=DNS:api.github.com,DNS:github.com", "-keyout", "/tmp/gh.key", "-out", "/tmp/gh.crt"]);

const seen: { method: string; path: string; auth: string | null }[] = [];
const github = Bun.serve({
  port: 443,
  hostname: "127.0.0.1",
  tls: { cert: Bun.file("/tmp/gh.crt"), key: Bun.file("/tmp/gh.key") },
  fetch(req) {
    const url = new URL(req.url);
    const auth = req.headers.get("authorization");
    seen.push({ method: req.method, path: url.pathname, auth });
    const m = /^\/repos\/(acme\/[\w.-]+)\/pulls\/(\d+)$/.exec(url.pathname);
    if (req.method === "GET" && m) return auth === `token ${tokenFor(m[1] ?? "")}` || auth === `Bearer ${tokenFor(m[1] ?? "")}` ? Response.json({ number: Number(m[2]), title: "a fake pull request" }) : Response.json({ message: "Bad credentials" }, { status: 401 });
    // What GitHub says to a token that only reads.
    if (req.method !== "GET") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});

const page = Bun.serve({
  port: 4173,
  hostname: "127.0.0.1",
  fetch: () => new Response('<!doctype html><title>t</title><body>loading</body><script>document.body.textContent = "rendered by " + "script"</script>', { headers: { "content-type": "text/html" } }),
});

const env = { PATH: process.env.PATH ?? "", HOME, AIDENHQ_SANDBOX_TOKEN: SBX, AIDENHQ_GATEWAY_URL: "http://127.0.0.1:8200", GH_REPO: "acme/app", SSL_CERT_FILE: "/tmp/gh.crt", GH_CONFIG_DIR: `${HOME}/gh` };
const results: Record<string, { code: number; out: string }> = {};
async function run(name: string, argv: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawn(argv, { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe", cwd: "/workspace" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  log(`$ ${argv.join(" ")}\n${out}${err}`);
  results[name] = { code, out: out.trim() + (err ? `\n${err.trim()}` : "") };
}

await run("api", ["gh", "api", "repos/acme/app/pulls/1"]);
await run("named", ["gh", "api", "repos/acme/lib/pulls/2"]);
await run("verbose", ["gh", "api", "--verbose", "repos/acme/app/pulls/1"]);
await run("debug", ["gh", "api", "repos/acme/app/pulls/1"], { GH_DEBUG: "api" });
await run("authToken", ["gh", "auth", "token"]);
await run("authStatus", ["gh", "auth", "status", "--show-token"]);
await run("outside", ["gh", "api", "repos/evil/x/pulls/1"]);
await run("write", ["gh", "api", "-X", "POST", "repos/acme/app/issues/1/comments", "-f", "body=hi"]);
await run("noRepo", ["env", "-u", "GH_REPO", "gh", "api", "repos/acme/app/pulls/1"]);
await run("flagValue", ["gh", "repo", "view", "--json=name", "acme/other"]);
await run("browser", ["chromium", "--dump-dom", "http://127.0.0.1:4173/"]);

writeFileSync(`${OUT}/results.json`, JSON.stringify({ results, asked, seen }));
// The host reads and removes what this uid wrote (Chrome makes 0700 folders in HOME).
Bun.spawnSync(["chmod", "-R", "a+rwX", OUT]);
kernel.stop(true);
github.stop(true);
page.stop(true);
