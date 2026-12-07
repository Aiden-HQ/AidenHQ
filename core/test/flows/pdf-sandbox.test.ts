import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedRunner } from "../../src/modhost/index.ts";

const linux = process.platform === "linux";
const sandboxed = linux ? test : test.skip;

// What task_file_read's PDF extraction runs through: poppler's process, not the kernel's.
sandboxed("an extraction process sees neither the vault, nor the kernel's environment, nor the network", async () => {
  const prior = process.env["AHQ_PDFBOX_SECRET"];
  const vault = mkdtempSync(join(tmpdir(), "ahq-pdf-vault-"));
  writeFileSync(join(vault, "agent_token_key"), "secret");
  process.env["AHQ_PDFBOX_SECRET"] = "kernel-env-secret";
  const listener = createServer((s) => s.end("reached")).listen(0, "127.0.0.1");
  await new Promise((r) => listener.once("listening", r));
  try {
  const port = (listener.address() as { port: number }).port;
  const probe = `test -e ${vault}/agent_token_key && echo VAULT; test -e /proc/${process.pid} && echo KERNEL_PROC; env; (exec 3<>/dev/tcp/127.0.0.1/${port} && cat <&3) 2>/dev/null; echo done`;
  const cmd = isolatedRunner()?.("bash", ["-c", probe]);
  expect(cmd).toBeDefined();
  // Async, so the listener can answer a process that did reach it.
  const proc = Bun.spawn([...(cmd?.argv ?? [])], { env: cmd?.env ?? {}, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  expect(out).toContain("done");
  expect(out).not.toContain("VAULT");
  expect(out).not.toContain("KERNEL_PROC");
  expect(out).not.toContain("kernel-env-secret");
  expect(out).not.toContain("reached");
  } finally {
    if (prior === undefined) delete process.env["AHQ_PDFBOX_SECRET"];
    else process.env["AHQ_PDFBOX_SECRET"] = prior;
    listener.close();
    rmSync(vault, { recursive: true, force: true });
  }
});
