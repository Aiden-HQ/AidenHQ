import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const bin = join(dirname(fileURLToPath(import.meta.url)), "../../bin/aidenhq.ts");

/** Runs one `aidenhq` entry as its own process, as the updater does inside the image. */
export async function aidenhq(args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(["bun", bin, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out + err };
}

export function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port ?? 0;
  void s.stop(true);
  return port;
}
