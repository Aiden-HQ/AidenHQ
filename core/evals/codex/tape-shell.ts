// Codex's shell in the replay eval's box (Dockerfile). Two forms:
// - `line <real shell> <args>`: the box's `bash`/`sh`/`zsh`. A `bash -lc <command>` from Codex goes to the replay first, which
//   answers it from the legacy recording of the same line or the agent's skill files; else the real shell runs it in the box,
//   marked (AIDENHQ_EVAL_LINE) so the reads below are answered by the replay. Any other shell runs for real.
// - `read <name> <real or -> <args>`: the box's `gh`, `curl`, `wget` and `git`, inside a marked line only (the wrapper checks):
//   the replay answers what it reads from the recordings (evals/shell-tape.ts), or says the box runs it (a local `git`).
// Argv: <form> … as above.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const [form = "", ...rest] = process.argv.slice(2);
const TOOL = "eval_shell";

function run(real: string, args: string[], env: NodeJS.ProcessEnv = process.env): never {
  const r = spawnSync(real, args, { stdio: "inherit", env });
  process.exit(r.status ?? 1);
}

const spec = () => z.looseObject({ kernelUrl: z.string() }).parse(JSON.parse(readFileSync(join(process.env["AIDENHQ_OUT"] ?? "/aidenhq-out", "session.json"), "utf8")));
const Answer = z.looseObject({ result: z.looseObject({ content: z.array(z.looseObject({ text: z.string().optional() })).optional() }).optional(), error: z.looseObject({ message: z.string().optional() }).optional() });
const Verdict = z.object({ how: z.string(), exit: z.number(), output: z.string(), file: z.string().optional() });

async function ask(token: string, args: Record<string, unknown>): Promise<z.infer<typeof Verdict>> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOL, arguments: args } });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const url = `${spec().kernelUrl}/mcp`;
  // The kernel answers 503 while the run is between attempts: asked again for a while, as Codex asks its MCP server.
  let text: string | undefined;
  for (let i = 0; i < 30 && text === undefined; i++) {
    const r = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(120_000) }).catch(() => undefined);
    if (r?.ok) {
      const out = Answer.catch({}).parse(await r.json().catch(() => undefined));
      text = out.result?.content?.[0]?.text ?? String(out.error?.message ?? "no answer");
    } else {
      await r?.body?.cancel();
      await Bun.sleep(1000);
    }
  }
  try {
    return Verdict.parse(JSON.parse(text ?? ""));
  } catch {
    return { how: "missed", exit: 1, output: `eval shell: ${text === undefined ? "the replay never answered" : text.slice(0, 300)}\n` };
  }
}

const token = process.env["AIDENHQ_SANDBOX_TOKEN"];
if (form === "line") {
  const [real = "/bin/bash", ...args] = rest;
  const parent = (() => {
    try {
      return readFileSync(`/proc/${process.ppid}/comm`, "utf8").trim();
    } catch {
      return "";
    }
  })();
  const cmd = args.length === 2 && (args[0] === "-lc" || args[0] === "-c") ? args[1] : undefined;
  // Only Codex's own command lines are answered; a shell inside a line (already marked), or one the runner starts, is real.
  if (!token || !parent.startsWith("codex") || process.env["AIDENHQ_EVAL_LINE"]) run(real, args);
  // Codex's shell in another form (an interactive session, a script file) would bypass the replay: it is refused instead.
  if (cmd === undefined) {
    process.stderr.write(`eval shell: only \`${real} -lc <command>\` is answered in the replay\n`);
    process.exit(126);
  }
  const line = randomBytes(6).toString("hex");
  const v = await ask(token, { cmd, line });
  if (v.how === "box") run(real, args, { ...process.env, AIDENHQ_EVAL_LINE: line });
  process.stdout.write(v.output);
  process.exit(v.exit);
} else if (form === "read") {
  const [name = "", real = "-", ...args] = rest;
  const line = process.env["AIDENHQ_EVAL_LINE"];
  if (!token || !line) {
    if (real === "-") {
      process.stderr.write(`${name}: command not found\n`);
      process.exit(127);
    }
    run(real, args);
  }
  // Whether a `git` read is inside a checkout the box holds: then the box answers it itself.
  const inRepo = name === "git" && real !== "-" && (spawnSync(real, ["rev-parse", "--is-inside-work-tree"], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", cwd: gitDir(args) }).stdout ?? "").trim() === "true";
  const ghRepo = process.env["GH_REPO"];
  const v = await ask(token, { argv: [name, ...args], line, ...(ghRepo ? { gh_repo: ghRepo } : {}), ...(inRepo ? { in_repo: true } : {}) });
  if (v.how === "run" && real !== "-") run(real, args);
  if (v.file !== undefined) {
    const at = name === "wget" ? flag(args, ["-O", "--output-document"]) : flag(args, ["-o", "--output"]);
    if (at) writeFileSync(resolve(at), v.file);
  }
  process.stdout.write(v.output);
  process.exit(v.exit);
} else {
  process.stderr.write("eval shell: unknown form\n");
  process.exit(2);
}

function flag(args: readonly string[], names: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    for (const n of names) {
      if (a === n) return args[i + 1];
      if (n.startsWith("--") && a.startsWith(`${n}=`)) return a.slice(n.length + 1);
    }
  }
  return undefined;
}
function gitDir(args: readonly string[]): string {
  const i = args.indexOf("-C");
  return i >= 0 && args[i + 1] ? resolve(args[i + 1] ?? ".") : process.cwd();
}
