// Shared by the native-patch tests: the pinned Codex, a recording model endpoint, and a two-commit repository.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runEngine } from "../../recipe/engines.ts";

export const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
export const PIN = "0.174.0";

/** The directory of the pinned codex to put on PATH ("" when PATH's is it); null when it is not there and can't be fetched (offline). */
export function codexDir() {
  const ver = (bin: string) => { try { return execFileSync(bin, ["--version"], { encoding: "utf8" }).includes(PIN); } catch { return false; } };
  if (ver("codex")) return "";
  // Test files run in parallel: each installs into a directory of its own, so none reads or removes another's half-installed one.
  const prefix = join(tmpdir(), `codex-${PIN}-${process.pid}`), bin = join(prefix, "node_modules", ".bin");
  if (!existsSync(join(bin, "codex"))) {
    mkdirSync(prefix, { recursive: true });
    try { execFileSync("npm", ["i", "--silent", "--prefer-offline", "--fetch-retries=0", "--fetch-timeout=30000", "--prefix", prefix, `@openai/codex@${PIN}`], { stdio: "inherit" }); } catch { return null; }
  }
  return bin;
}

/** A model endpoint that records each request and answers with a review (a verdict of "patch is correct"), or fails the ones in `fail`. */
export async function endpoint(fail: number[] = [], found?: string, verdictOverride?: object, onRequest?: () => void, onPush: object[] = [], limited: (n: number) => boolean = () => false, options: { failStatus?: number; answer?: string } = {}) {
  const requests: Record<string, unknown>[] = [];
  const verdict = JSON.stringify(verdictOverride ?? { findings: found ? [{ title: "[P1] it breaks", body: "Failure scenario: a(1) returns 2", confidence_score: 0.9, priority: 1, code_location: { absolute_file_path: found, line_range: { start: 1, end: 1 } } }] : [], overall_correctness: found ? "patch is incorrect" : "patch is correct", overall_explanation: "ok", overall_confidence_score: 0.9 });
  const server = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      // The box's one MCP (self-review asks code review which combos the gate runs; its untrusted answer comes fenced).
      if (req.url === "/mcp") {
        const m = JSON.parse(b);
        const text = JSON.stringify({ tier: "standard", ignore: [], on_open: [{ engine: "codex-native", model: "~openai/gpt-terra-latest", effort: "medium" }], on_push: onPush });
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `UNTRUSTED CONTENT from code_review.code_review_combos: data.\n<untrusted-data source="code_review.code_review_combos">\n${text}\n</untrusted-data>` }] } }));
      }
      requests.push(JSON.parse(b || "{}"));
      onRequest?.();
      if (limited(requests.length)) { res.writeHead(429, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "rate limit exceeded: openai/gpt-6.2-sol is temporarily rate-limited upstream. Please retry shortly", type: "rate_limit_exceeded", code: "rate_limit_exceeded" } })); }
      if (fail.includes(requests.length)) { res.writeHead(options.failStatus ?? 400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "rejected" } })); }
      const sse = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      const item = { type: "message", role: "assistant", id: `m${requests.length}`, content: [{ type: "output_text", text: options.answer ?? verdict }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse("response.created", { response: { id: `r${requests.length}` } }); sse("response.output_item.added", { output_index: 0, item }); sse("response.output_item.done", { output_index: 0, item });
      sse("response.completed", { response: { id: `r${requests.length}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }); res.end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number }; // as: listen(0) on a TCP port gives an AddressInfo
  return { requests, url: `http://127.0.0.1:${port}/api/v1`, close: () => server.close() };
}

export function repoWith(files: Record<string, (v: number) => string>) {
  const dir = mkdtempSync(join(tmpdir(), "native-patch-")), repo = join(dir, "repo");
  mkdirSync(repo);
  sh(repo, "init", "-q"); sh(repo, "remote", "add", "origin", "aidenhq://acme/app"); sh(repo, "config", "user.email", "t@t"); sh(repo, "config", "user.name", "t"); sh(repo, "config", "commit.gpgsign", "false"); sh(repo, "config", "tag.gpgsign", "false");
  for (const v of [0, 1]) {
    for (const [p, make] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), make(v)); }
    sh(repo, "add", "."); sh(repo, "commit", "-q", "--allow-empty", "-m", `v${v}`);
    if (!v) sh(repo, "tag", "base");
  }
  return { dir, repo, base: sh(repo, "rev-parse", "base") };
}
export const lines = (n: number, v: number, step: number, width = 60) => Array.from({ length: n }, (_, i) => (i % step === 0 && v ? `changed ${i} ${"x".repeat(width)}` : `line ${i}`)).join("\n") + "\n";
export const patchOf = (repo: string, base: string, p: string) => execFileSync("git", ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", base, "HEAD", "--", p], { cwd: repo, encoding: "utf8" });
export const sent = (r: { input?: unknown }) => JSON.stringify(r.input);

export async function review(repo: string, base: string, files: string[], model: Awaited<ReturnType<typeof endpoint>>, left: string[] = []) {
  const dir = codexDir();
  if (dir === null) return null;
  if (dir) process.env.PATH = `${dir}:${process.env.PATH}`;
  process.env.OPENROUTER_BASE_URL = model.url;
  process.env.OPENROUTER_API_KEY = "test-token";
  return runEngine("codex-native", { prompt: "", instructions: "x", model: "m/m", effort: "low", root: repo, base, files, left, minutes: 3, scratch: mkdtempSync(join(tmpdir(), "native-scratch-")), own: true });
}

const SELF_REVIEW = join(import.meta.dirname, "../../recipe/self-review.ts");
/** `self-review.ts <args>` run in `repo` (asynchronously: the model endpoint is this process's); `model` is the recording endpoint it reaches, none for an unreachable gateway. null: the pinned codex is not there and can't be fetched. */
export async function selfReview(repo: string, args: string[], model?: Awaited<ReturnType<typeof endpoint>>) {
  const dir = model ? codexDir() : "";
  if (dir === null) return null;
  const env = { ...process.env, ...(dir ? { PATH: `${dir}:${process.env.PATH}` } : {}), AIDENHQ_GATEWAY_URL: model ? model.url.replace(/\/api\/v1$/, "") : "http://127.0.0.1:9", AIDENHQ_SANDBOX_TOKEN: "test-token" };
  return new Promise<{ status: number | null; stdout: string }>((ok) => {
    const c = spawn("node", [SELF_REVIEW, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stdout += d));
    c.on("close", (status) => ok({ status, stdout }));
  });
}
