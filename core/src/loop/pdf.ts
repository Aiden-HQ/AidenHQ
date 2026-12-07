import { spawn } from "node:child_process";
import { detectSandbox, GIB, type Sandbox } from "../modhost/sandbox.ts";

const OUT_MAX = 4 * 1024 * 1024;

export const isPdf = (mime: string, name: string) => mime.toLowerCase() === "application/pdf" || /\.pdf$/i.test(name);

let box: Sandbox | null | undefined;
// The module workers' sandbox, found once: poppler reads untrusted attachments, so it runs where the vault, the kernel's
// environment and the network are out of view (the kernel never starts without it on Linux).
const sandbox = () => (box === undefined ? (box = ((r) => ("sandbox" in r ? r.sandbox : null))(detectSandbox())) : box);

/** The argv and env that run `argv` (an absolute path, as the sandbox's system directories show it) with only its stdin and stdout. */
export function sandboxedRun(s: Sandbox, argv: string[]): { argv: string[]; env: Record<string, string> } {
  const run = s.spawnArgs({ env: {}, argv, ro: [], rw: [], memoryBytes: 2 * GIB });
  // The development sandbox runs the host's own binary, found on the host's PATH.
  return s.kind === "bwrap" ? run : { argv: run.argv, env: { ...run.env, PATH: process.env["PATH"] ?? "/usr/bin:/bin" } };
}

/** A PDF's text (pdftotext from poppler-utils, as the legacy board made it), or "" when there is none or it fails. */
export function pdfText(data: Uint8Array, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve) => {
    let child;
    try {
      const s = sandbox();
      if (!s) return resolve("");
      const run = sandboxedRun(s, [s.kind === "bwrap" ? "/usr/bin/pdftotext" : "pdftotext", "-layout", "-enc", "UTF-8", "-", "-"]);
      child = spawn(run.argv[0] ?? "", run.argv.slice(1), { stdio: ["pipe", "pipe", "ignore"], env: run.env });
    } catch {
      return resolve("");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve("");
    });
    child.stdout.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= OUT_MAX) chunks.push(c);
      else child.kill("SIGKILL");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? Buffer.concat(chunks).toString("utf8").replace(/\f/g, "\n\n").trim() : "");
    });
    child.stdin.on("error", () => {});
    child.stdin.end(data);
  });
}
