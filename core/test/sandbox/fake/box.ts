// A scriptable fake box for the launcher tests. It reads /aidenhq-out/session.json and runs the `;`-separated steps of its
// `prompt`: progress, model, messages, env, connect=host:port,.., listen=port, wait=name (writes at-<name> to the out folder, then waits for the test's go-<name>), symlink, linkresult=path, sleep=seconds, result. Steps run in order;
// a prompt without `result` exits without one. The default is `progress;result`.
import { appendFileSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";

const out = "/aidenhq-out";
const spec = JSON.parse(readFileSync(`${out}/session.json`, "utf8"));
const base = process.env.AIDENHQ_GATEWAY_URL ?? "";

const tryConnect = (target: string) =>
  new Promise<boolean>((resolve) => {
    const [host = "", port = ""] = target.split(":");
    const s = connect({ host, port: Number(port), timeout: 3000 });
    s.on("connect", () => (s.destroy(), resolve(true)));
    s.on("timeout", () => (s.destroy(), resolve(false)));
    s.on("error", () => resolve(false));
  });

const steps: Record<string, (arg: string) => Promise<void> | void> = {
  progress: () => appendFileSync(`${out}/progress.jsonl`, `${JSON.stringify({ at: new Date().toISOString(), step: "hello" })}\n`),
  model: async () => {
    const r = await fetch(`${base}/api/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.AIDENHQ_SANDBOX_TOKEN}` },
      body: JSON.stringify({ model: spec.model, input: "hi" }),
    });
    writeFileSync(`${out}/model.json`, JSON.stringify({ status: r.status, body: await r.text() }));
  },
  // A Claude Code harness's call, as harness-claude.ts makes it: ANTHROPIC_BASE_URL is the spec's `${kernelUrl}/api`, the box's token the bearer.
  messages: async () => {
    const r = await fetch(`${spec.kernelUrl}/api/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${process.env.AIDENHQ_SANDBOX_TOKEN}` },
      body: JSON.stringify({ model: spec.model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    writeFileSync(`${out}/messages.json`, JSON.stringify({ status: r.status }));
  },
  // Everything in the box's environment, as a harness's Bash would see it.
  env: () => writeFileSync(`${out}/env.json`, JSON.stringify(process.env)),
  connect: async (arg) => {
    // All at once: a refused target costs its whole timeout, so the targets are not tried one after another.
    const targets = arg.split(",");
    const found = Object.fromEntries(await Promise.all(targets.map(async (t) => [t, await tryConnect(t)] as const)));
    writeFileSync(`${out}/connect.json`, JSON.stringify(found));
  },
  listen: (arg) => void createServer((s) => s.end()).listen(Number(arg), "0.0.0.0"),
  symlink: () => {
    symlinkSync("/etc/hostname", `${out}/escape-file`);
    symlinkSync("/etc", `${out}/escape-dir`);
  },
  // result.json as a link to a file on the host: a launcher that follows it would read the host's file.
  linkresult: (arg) => symlinkSync(arg, `${out}/result.json`),
  wait: async (arg) => {
    writeFileSync(`${out}/at-${arg}`, "1");
    while (!existsSync(`${out}/go-${arg}`)) await new Promise((r) => setTimeout(r, 50));
  },
  sleep: (arg) => new Promise((r) => setTimeout(r, Number(arg) * 1000)),
  result: () =>
    writeFileSync(
      `${out}/result.json`,
      JSON.stringify({ exit: "done", final: "ok", harnessSession: null, steered: [] }),
    ),
};

for (const step of String(spec.prompt || "progress;result").split(";")) {
  const [name = "", arg = ""] = step.trim().split("=");
  const run = steps[name];
  if (!run) throw new Error(`unknown step ${name}`);
  await run(arg);
}
// A listening step keeps the process alive only through a following sleep.
process.exit(0);
