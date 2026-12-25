// The owner's key wraps from the updater's side (docs/design/master-key.md): a backup carries them, a restore on a clean server opens
// the data key with the owner's password or recovery code. The updater holds no key: every step is a one-shot of the kernel image,
// `aidenhq key-wraps`, with the answer in a root-only file and the password on stdin from memory, never argv, a file or a log.
import { chownSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Paths, UID } from "./compose.ts";
import type { Exec } from "./host.ts";

/** The backup's file beside the dump in its generation. */
export const KEY_WRAPS_FILE = "key-wraps.json";
/** The running release's kernel has no `aidenhq key-wraps` (`aidenhq` answers an unknown entry with exit 2): a release from before
 *  password-opened backups, which the newest updater can run after a rollback. */
export class NoKeyWraps extends Error {}
// Better Auth's maxPasswordLength, which the board's password checks hold to (in UTF-16 units, as `length` counts).
const MAX_PASSWORD = 128;

const Exported = z.union([
  z.strictObject({ need: z.enum(["first-run", "signin", "password", "wrong-password", "recovery"]) }),
  z.strictObject({ stamp: z.string(), wraps: z.array(z.unknown()), file: z.unknown().optional() }),
]);
export type Exported = z.infer<typeof Exported>;

type KeyWraps = {
  /** The owner's portable wraps and the stamp of the moment they were read; with `dump`, the backup's file for that dump. With
   *  `password`, an owner with no wrap bound to the stored hash is enrolled first (one attempt). */
  export(o: { dump?: string; password?: string }): Promise<Exported>;
  /** The data key opened from a backup's wraps file by the password or code, answered only as a server wrap under this server's
   *  master key; undefined when it does not open, or the file is not the one written for `dump`. */
  open(wrapsFile: string, dump: string, secret: string): Promise<unknown>;
  /** The restored database's server wrap replaced by `wrap` (made by `open` on this server). */
  server(wrap: unknown): Promise<void>;
};

/** `compose`: the argv that runs the kernel service's one-offs (`docker compose -p … -f …`). */
export function keyWraps(exec: Exec, compose: string[], paths: Pick<Paths, "run">): KeyWraps {
  const dir = join(paths.run, "updater");
  // A file the kernel's uid writes or reads, on the folder only root and the kernel's own mount reach.
  const kernelFile = (name: string, body = "", mode = 0o600) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${name}-${crypto.randomUUID()}`);
    writeFileSync(file, body, { mode });
    if (process.getuid?.() === 0) chownSync(file, UID, UID);
    return file;
  };
  // `deps: false` for the unwrap, which needs no database: a refused restore never starts a service.
  const run = async (args: string[], stdin?: string, deps = true): Promise<unknown> => {
    const out = kernelFile("key-wraps");
    try {
      const r = await exec([...compose, "run", "--rm", "-T", ...(deps ? [] : ["--no-deps"]), "kernel", "key-wraps", ...args, "--out", out], { ...(stdin !== undefined ? { stdin } : {}), timeoutMs: 180_000 });
      if (r.code === 2) throw new NoKeyWraps("this release's kernel predates password-opened backups");
      if (r.code !== 0) throw new Error(`aidenhq key-wraps failed (exit ${r.code}): ${r.err.trim().slice(-300)}`);
      return JSON.parse(readFileSync(out, "utf8"));
    } finally {
      rmSync(out, { force: true });
    }
  };
  return {
    export: async (o) => Exported.parse(await run([...(o.dump ? ["--dump", o.dump] : []), ...(o.password !== undefined ? ["--enrol"] : [])], o.password)),
    async open(wrapsFile, dump, secret) {
      const copy = kernelFile("wraps", readFileSync(wrapsFile, "utf8"));
      try {
        return z.object({ wrap: z.unknown().optional() }).parse(await run(["--open", copy, "--dump", dump], secret, false)).wrap;
      } finally {
        rmSync(copy, { force: true });
      }
    },
    async server(wrap) {
      const r = await exec([...compose, "run", "--rm", "-T", "kernel", "key-wraps", "--server"], { stdin: JSON.stringify(wrap), timeoutMs: 180_000 });
      if (r.code !== 0) throw new Error(`wrapping the restored data key under this server's master key failed (exit ${r.code}): ${r.err.trim().slice(-300)}`);
    },
  };
}

/** The owner's password or recovery code: with `--password-stdin`, stdin raw to EOF (a password may hold a newline), else typed on
 *  the terminal with echo off. Bounded as the board bounds a password. */
export async function askSecret(what: string, fromStdin: boolean, stdin: AsyncIterable<Uint8Array> = Bun.stdin.stream()): Promise<string> {
  let text = "";
  if (fromStdin) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of stdin) {
      size += c.length;
      if (size > 4 * MAX_PASSWORD) throw new Error(`the ${what} on stdin is longer than ${MAX_PASSWORD} characters`);
      chunks.push(c);
    }
    // ignoreBOM: a password may begin with U+FEFF, and the board accepts it as typed.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } else {
    if (!process.stdin.isTTY) throw new Error(`no terminal to type the ${what} on: pipe it with --password-stdin`);
    // Echo goes off before the prompt shows, so nothing typed or pasted at it lands in the terminal's transcript.
    if (Bun.spawnSync(["stty", "-echo"], { stdin: "inherit" }).exitCode !== 0) throw new Error(`the terminal's echo could not be turned off: pipe the ${what} with --password-stdin`);
    // Echo comes back however the prompt ends: an answer, an error, or Ctrl+C (whose default exit would skip `finally`).
    const echo = () => Bun.spawnSync(["stty", "echo"], { stdin: "inherit" });
    const interrupted = () => (echo(), process.stderr.write("\n"), process.exit(130));
    process.once("SIGINT", interrupted);
    process.stderr.write(`the owner's ${what}: `);
    try {
      for await (const line of console) {
        text = line;
        break;
      }
    } finally {
      process.off("SIGINT", interrupted);
      echo();
      process.stderr.write("\n");
    }
  }
  if (text.length > MAX_PASSWORD) throw new Error(`the ${what} is longer than ${MAX_PASSWORD} characters`);
  return text;
}
