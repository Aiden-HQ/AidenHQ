// Codex's shell in the replay eval's box (Dockerfile): `bash -lc <command>` from Codex never runs here. The command goes to
// the replay over the box's own MCP endpoint, which answers it from the legacy recordings (evals/shell-tape.ts) or says it may
// run here (a read of the agent's own skill files, or plumbing). Anything not Codex's (another caller, another form) runs the
// real shell. Argv: <real shell> <the shell's own arguments>.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const [real = "/bin/bash", ...args] = process.argv.slice(2);
const TOOL = "eval_shell";

function runReal(): never {
  const r = Bun.spawnSync([real, ...args], { stdio: ["inherit", "inherit", "inherit"] });
  process.exit(r.exitCode ?? 1);
}

const parent = (() => {
  try {
    return readFileSync(`/proc/${process.ppid}/comm`, "utf8").trim();
  } catch {
    return "";
  }
})();
const token = process.env["AIDENHQ_SANDBOX_TOKEN"];
const cmd = args.length === 2 && (args[0] === "-lc" || args[0] === "-c") ? args[1] : undefined;
if (!token || !parent.startsWith("codex")) runReal();
// Codex's shell in another form (an interactive session, a script file) would run for real: it is refused instead.
if (cmd === undefined) {
  process.stderr.write(`eval shell: only \`${real} -lc <command>\` is answered in the replay\n`);
  process.exit(126);
}

const spec = z.looseObject({ kernelUrl: z.string() }).parse(JSON.parse(readFileSync(join(process.env["AIDENHQ_OUT"] ?? "/aidenhq-out", "session.json"), "utf8")));
const Answer = z.looseObject({ result: z.looseObject({ content: z.array(z.looseObject({ text: z.string().optional() })).optional() }).optional(), error: z.looseObject({ message: z.string().optional() }).optional() });
const Verdict = z.object({ local: z.literal(true).optional(), exit: z.number().optional(), output: z.string().optional() });
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOL, arguments: { cmd } } });
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };

// The kernel answers 503 while the run is between attempts: asked again for a while, as Codex asks its MCP server.
let text: string | undefined;
for (let i = 0; i < 30 && text === undefined; i++) {
  const r = await fetch(`${spec.kernelUrl}/mcp`, { method: "POST", headers, body, signal: AbortSignal.timeout(120_000) }).catch(() => undefined);
  if (r?.ok) {
    const out = Answer.catch({}).parse(await r.json().catch(() => undefined));
    text = out.result?.content?.[0]?.text ?? String(out.error?.message ?? "no answer");
  } else {
    await r?.body?.cancel();
    await Bun.sleep(1000);
  }
}
const verdict = ((): z.infer<typeof Verdict> => {
  try {
    return Verdict.parse(JSON.parse(text ?? ""));
  } catch {
    return { exit: 1, output: `eval shell: ${text === undefined ? "the replay never answered" : text.slice(0, 300)}\n` };
  }
})();
if (verdict.local) runReal();
process.stdout.write(verdict.output ?? "");
process.exit(verdict.exit ?? 1);
