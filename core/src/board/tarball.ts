// A gzipped tar of plain files, written and read in memory: the build handover's folders (transfers.ts). The reader takes
// what GNU tar and bsdtar write (ustar, pax `path`, GNU long names) and refuses anything but regular files and directories.
import { gunzipSync, gzipSync } from "node:zlib";

export type Entry = { path: string; data: Buffer };
export class TarRefused extends Error {}
const refuse = (msg: string): never => {
  throw new TarRefused(msg);
};

const BLOCK = 512;
const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, "0")}\0`;

function header(name: string, size: number, type: string): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, "utf8");
  h.write(octal(0o644, 8), 100);
  h.write(octal(0, 8), 108);
  h.write(octal(0, 8), 116);
  h.write(octal(size, 12), 124);
  h.write(octal(0, 12), 136);
  h.fill(" ", 148, 156);
  h.write(type, 156);
  h.write("ustar\0" + "00", 257, "latin1");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return h;
}
const padded = (b: Buffer) => Buffer.concat([b, Buffer.alloc((BLOCK - (b.length % BLOCK)) % BLOCK)]);

/** The entries as a .tar.gz, in the order given; a name over 100 bytes goes in a pax `path` record. */
export function pack(entries: Entry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    if (Buffer.byteLength(e.path) > 100) {
      const rec = (n: number) => `${n} path=${e.path}\n`;
      let len = Buffer.byteLength(rec(0));
      while (Buffer.byteLength(rec(len)) !== len) len = Buffer.byteLength(rec(len));
      const pax = Buffer.from(rec(len));
      parts.push(header("PaxHeader", pax.length, "x"), padded(pax));
    }
    // A name past 100 bytes is cut at a character boundary: readers take the pax `path` above, never this short copy.
    parts.push(header(Buffer.from(e.path).subarray(0, 100).toString("utf8"), e.data.length, "0"), padded(e.data));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}

/** A member's name as a plain relative path, or why not. */
function plain(name: string): string {
  const p = name.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!p || p.startsWith("/") || p.includes("\\") || p.split("/").some((s) => !s || s === "." || s === ".." || /[\0-\x1f]/.test(s))) return refuse(`${name.slice(0, 120)}: not a plain relative path`);
  return p;
}

/** The regular files of a .tar.gz (directories dropped, macOS's AppleDouble `._*` copies left out), within the limits. */
export function unpack(gz: Buffer, limits: { bytes: number; files: number }): Entry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: limits.bytes });
  } catch (e) {
    return refuse(/buffer|length/i.test(e instanceof Error ? e.message : "") ? `the archive unpacks to over ${limits.bytes} bytes` : "not a .tar.gz");
  }
  const out: Entry[] = [];
  const seen = new Set<string>();
  let longName: string | undefined;
  for (let pos = 0; ; ) {
    if (pos + BLOCK > tar.length) refuse("the archive is truncated");
    const h = tar.subarray(pos, pos + BLOCK);
    if (h.every((b) => b === 0)) break;
    const str = (o: number, n: number) => h.subarray(o, o + n).toString("utf8").replace(/\0[\s\S]*$/, "");
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : (h[i] ?? 0);
    if (parseInt(str(148, 8).trim(), 8) !== sum) refuse("the archive has a damaged header");
    const sizeText = str(124, 12).trim();
    const size = /^[0-7]+$/.test(sizeText) ? parseInt(sizeText, 8) : refuse("the archive has an unreadable member size");
    const type = str(156, 1) || "0";
    const body = tar.subarray(pos + BLOCK, pos + BLOCK + size);
    if (body.length !== size) refuse("the archive is truncated");
    pos += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "x") {
      // A pax record: "<len> key=value\n"; only `path` matters here (bsdtar adds others, such as macOS's xattrs).
      for (const m of body.toString("utf8").matchAll(/(\d+) ([^=]+)=([^\n]*)\n/g)) if (m[2] === "path") longName = m[3];
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0[\s\S]*$/, "");
      continue;
    }
    if (type === "g") continue;
    const prefix = h.subarray(257, 262).toString("latin1") === "ustar" ? str(345, 155) : "";
    const name = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    longName = undefined;
    if (type === "5") continue;
    const path = plain(name);
    if (type !== "0" && type !== "7") refuse(`${path.slice(0, 120)}: only plain files and folders (no links)`);
    if ((path.split("/").pop() ?? "").startsWith("._")) continue;
    if (seen.has(path)) refuse(`${path.slice(0, 120)} is in the archive twice`);
    seen.add(path);
    if (out.length >= limits.files) refuse(`over ${limits.files} files`);
    out.push({ path, data: Buffer.from(body) });
  }
  return out;
}
