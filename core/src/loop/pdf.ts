import { spawn } from "node:child_process";

const OUT_MAX = 4 * 1024 * 1024;

export const isPdf = (mime: string, name: string) => mime.toLowerCase() === "application/pdf" || /\.pdf$/i.test(name);

/** Runs a system tool where a compromise of it reaches no credential (the module host's sandbox). */
export type IsolatedRun = (tool: string, args: string[]) => { argv: string[]; env: Record<string, string> };

/** pdftotext's arguments: layout kept, UTF-8, the PDF on stdin and its text on stdout. */
export const PDFTOTEXT_ARGS = ["-layout", "-enc", "UTF-8", "-", "-"];

/** A PDF's text (pdftotext from poppler-utils, as the legacy board made it), or "" when there is none or it fails. */
export function pdfText(run: IsolatedRun | undefined, data: Uint8Array, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve) => {
    let child;
    try {
      if (!run) return resolve("");
      const cmd = run("pdftotext", PDFTOTEXT_ARGS);
      child = spawn(cmd.argv[0] ?? "", cmd.argv.slice(1), { stdio: ["pipe", "pipe", "ignore"], env: cmd.env });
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
