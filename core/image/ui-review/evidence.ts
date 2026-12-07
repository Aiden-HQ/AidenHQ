// A run's evidence between the box and the design module's store, file to tool, never through the model: `ui-review put` sends files with the job tool evidence-put (design_evidence_put: at most 8 MB per call, a recording alone) and `ui-review get` saves files with evidence-get (design_image as bytes) in PART-byte parts. Both are the design module's box ops, answered for this session's own task (box.ts).
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { boxOp } from "./box.ts";

/** The most file bytes one design_evidence_put stores, and the most a request may carry (the box op's own limit, less room). */
export const PUT_MAX = 8 * 1024 * 1024;
const REQUEST_MAX = 12 * 1024 * 1024 - 64 * 1024;
/** The most files design_evidence_put takes in one call. */
const PUT_FILES = 50;
export const NAME = /^[\w-][\w.-]{0,119}\.(png|jpg|webp|json|md|diff|webm)$/;
const ENVELOPE = 4096;

type File = { name: string; data: string };
export const putBytes = (run: string, files: File[]) => Buffer.byteLength(JSON.stringify({ run, files })) + ENVELOPE;

/** The calls a put makes: arguments grouped so each stores at most 8 MB in 50 files within a 12 MB request, a .webm alone. A file that can't fit one call is refused before anything is sent. */
export function batches(run: string, args: string[]): File[][] {
  const out: File[][] = [];
  let cur: File[] = [], bytes = 0;
  for (const a of args) {
    const at = a.lastIndexOf("="), path = at > 0 ? a.slice(0, at) : a, name = at > 0 ? a.slice(at + 1) : basename(a);
    if (!NAME.test(name)) throw new Error(`${name}: names are letters, digits, . _ -, ending .png .jpg .webp .json .md .diff or .webm`);
    const size = statSync(path).size;
    if (size > PUT_MAX) throw new Error(`${path} is over 8 MB`);
    const f = { name, data: readFileSync(path).toString("base64") };
    if (putBytes(run, [f]) > REQUEST_MAX) throw new Error(`${path}: its call would be over 12 MB`);
    if (name.endsWith(".webm")) { out.push([f]); continue; }
    if (cur.length && (cur.length >= PUT_FILES || bytes + size > PUT_MAX || putBytes(run, [...cur, f]) > REQUEST_MAX)) { out.push(cur); cur = []; bytes = 0; }
    cur.push(f); bytes += size;
  }
  if (cur.length) out.push(cur);
  return out;
}

export const PART = 600_000;

export async function putCommand(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { run: { type: "string" } } });
  if (!v.run || !positionals.length) { console.error("usage: ui-review put --run <id> <file>[=<name>]..."); return 2; }
  try {
    let n = 0;
    for (const files of batches(v.run, positionals)) { await boxOp("evidence-put", { run: v.run, files }, 300_000); n += files.length; }
    console.log(`${n} file${n === 1 ? "" : "s"} put on run ${v.run}`);
    return 0;
  } catch (e) { console.error(`ui-review put: ${(e as Error).message}`); return 1; }
}

export async function getCommand(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { run: { type: "string" }, out: { type: "string" } } });
  if (!v.run || !v.out || !positionals.length || positionals.some((n) => !NAME.test(n))) { console.error("usage: ui-review get --run <id> --out <dir> <name>..."); return 2; }
  mkdirSync(v.out, { recursive: true });
  let failed = 0;
  for (const name of positionals) {
    try {
      const parts: Buffer[] = [];
      for (let offset = 0, size = Infinity; offset < size; offset += PART) {
        const got = (await boxOp("evidence-get", { run: v.run, name, offset, length: PART }, 120_000)) as { data?: unknown; size?: unknown };
        if (typeof got.data !== "string" || typeof got.size !== "number") throw new Error("no data in the answer");
        size = got.size;
        parts.push(Buffer.from(got.data, "base64"));
      }
      writeFileSync(join(v.out, name), Buffer.concat(parts));
      console.log(`${join(v.out, name)}`);
    } catch (e) { failed++; console.error(`ui-review get ${name}: ${(e as Error).message.split("\n")[0]}`); }
  }
  return failed ? 1 : 0;
}

/** `ui-review attach`: files already on this task's run, attached to the task itself by the kernel (job tool evidence-attach). */
export async function attachCommand(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { run: { type: "string" } } });
  if (!v.run || !positionals.length || positionals.some((n) => !NAME.test(n))) { console.error("usage: ui-review attach --run <id> <name>..."); return 2; }
  try {
    // One file a call: the module hands the kernel each file's bytes, and a call carries at most one frame of them.
    let n = 0;
    for (const name of positionals) {
      const got = await boxOp("evidence-attach", { run: v.run, names: [name] }, 120_000);
      n += Array.isArray(got.attached) ? got.attached.length : 0;
    }
    console.log(`${n} file${n === 1 ? "" : "s"} attached to the task`);
    return 0;
  } catch (e) { console.error(`ui-review attach: ${(e as Error).message}`); return 1; }
}
