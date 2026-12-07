import { spawn } from "node:child_process";

const OUT_MAX = 4 * 1024 * 1024;

export const isPdf = (mime: string, name: string) => mime.toLowerCase() === "application/pdf" || /\.pdf$/i.test(name);

/** A PDF's text (pdftotext from poppler-utils, as the legacy board made it), or "" when there is none or it fails. */
export function pdfText(data: Uint8Array, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("pdftotext", ["-layout", "-enc", "UTF-8", "-", "-"], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" } });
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
