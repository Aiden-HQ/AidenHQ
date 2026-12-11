// The vault's data key, wrapped (docs/design/master-key.md): by the server key (`master.key`), by a key derived from the owner's
// password, and by one derived from a recovery code. The kernel wraps; the updater unwraps at restore with no database.
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { z } from "zod";

type WrapKind = "server" | "password" | "recovery";
const KDF = { alg: "scrypt", N: 131072, r: 8, p: 1 } as const;
const MAX_INPUT = 64 * 1024;

const b64 = (len: number) =>
  z.string().refine((s) => {
    const b = Buffer.from(s, "base64");
    return b.length === len && b.toString("base64") === s;
  }, `${len} bytes, canonical base64`);
const Kdf = z.strictObject({ alg: z.literal(KDF.alg), N: z.literal(KDF.N), r: z.literal(KDF.r), p: z.literal(KDF.p), salt: b64(16) });
export const Wrap = z.union([
  z.strictObject({ v: z.literal(1), kind: z.literal("server"), nonce: b64(12), box: b64(48) }),
  z.strictObject({ v: z.literal(1), kind: z.enum(["password", "recovery"]), kdf: Kdf, nonce: b64(12), box: b64(48) }),
]);
export type Wrap = z.infer<typeof Wrap>;

const aad = (kind: WrapKind) => Buffer.from(`aidenhq-key-wrap\n1\n${kind}`);

function seal(kek: Buffer, kind: WrapKind, dataKey: Buffer): { nonce: string; box: string } {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", kek, nonce);
  c.setAAD(aad(kind));
  return { nonce: nonce.toString("base64"), box: Buffer.concat([c.update(dataKey), c.final(), c.getAuthTag()]).toString("base64") };
}

function open(kek: Buffer, w: Wrap): Buffer | undefined {
  const box = Buffer.from(w.box, "base64");
  try {
    const d = createDecipheriv("aes-256-gcm", kek, Buffer.from(w.nonce, "base64"));
    d.setAAD(aad(w.kind));
    d.setAuthTag(box.subarray(32));
    return Buffer.concat([d.update(box.subarray(0, 32)), d.final()]);
  } catch {
    return undefined;
  }
}

// scrypt at these parameters holds 128 MiB while it runs: one derivation at a time, so sign-ins in flight can't stack them.
let deriving: Promise<unknown> = Promise.resolve();
function derive(input: Buffer, salt: Buffer): Promise<Buffer> {
  const run = () =>
    new Promise<Buffer>((ok, fail) => scrypt(input, salt, 32, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 256 * 1024 * 1024 }, (e, k) => (e ? fail(e) : ok(k))));
  const out = deriving.then(run, run);
  deriving = out.catch(() => undefined);
  return out;
}

// What the KDF reads: a password exactly as Better Auth's verifier normalises it (any spelling a sign-in accepts also opens the
// wrap), and a recovery code's decoded bytes. A code that does not decode is undefined.
function kdfInput(kind: "password" | "recovery", secret: string): Buffer | undefined {
  return kind === "password" ? Buffer.from(secret.normalize("NFKC"), "utf8") : recoveryBytes(secret);
}

export const serverWrap = (serverKey: Buffer, dataKey: Buffer): Wrap => ({ v: 1, kind: "server", ...seal(serverKey, "server", dataKey) });

export const openServerWrap = (serverKey: Buffer, w: Wrap): Buffer | undefined => (w.kind === "server" ? open(serverKey, w) : undefined);

export async function secretWrap(dataKey: Buffer, kind: "password" | "recovery", secret: string): Promise<Wrap> {
  const input = kdfInput(kind, secret);
  if (!input) throw new Error("not a recovery code");
  const salt = randomBytes(16);
  return { v: 1, kind, kdf: { ...KDF, salt: salt.toString("base64") }, ...seal(await derive(input, salt), kind, dataKey) };
}

/** The data key from a password or recovery wrap, or undefined when the secret does not open it. */
async function openSecretWrap(w: Wrap, secret: string): Promise<Buffer | undefined> {
  if (w.kind === "server") return undefined;
  const input = kdfInput(w.kind, secret);
  return input ? open(await derive(input, Buffer.from(w.kdf.salt, "base64")), w) : undefined;
}

// A backup's `key-wraps.json`: its owner's wraps, and a tag under the data key bound to the dump it was written beside, so a data
// key opened from it counts only for that dump.
const checkAad = (dump: string) => Buffer.from(`aidenhq-key-check\n1\n${dump}`);
const WrapsFile = z.strictObject({ v: z.literal(1), dump: z.string().regex(/^[0-9a-f]{64}$/), check: b64(28), wraps: z.array(Wrap).max(2) });
export type WrapsFile = z.infer<typeof WrapsFile>;

export function wrapsFile(dataKey: Buffer, dump: string, wraps: Wrap[]): WrapsFile {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", dataKey, nonce);
  c.setAAD(checkAad(dump));
  c.final();
  return { v: 1, dump, check: Buffer.concat([nonce, c.getAuthTag()]).toString("base64"), wraps };
}

/** Refused before any derivation unless it is small, strict, of no server wrap and at most one wrap of a kind. */
export function parseWrapsFile(text: string): WrapsFile {
  if (Buffer.byteLength(text) > MAX_INPUT) throw new Error("the key wraps file is too large");
  const f = WrapsFile.parse(JSON.parse(text));
  if (f.wraps.some((w) => w.kind === "server") || new Set(f.wraps.map((w) => w.kind)).size !== f.wraps.length) throw new Error("the key wraps file holds a server wrap or two wraps of one kind");
  return f;
}

/** The data key the password or recovery code opens from the file, only if it is the one its check was made under. */
export async function openWrapsFile(f: WrapsFile, secret: string): Promise<Buffer | undefined> {
  const check = Buffer.from(f.check, "base64");
  for (const w of f.wraps) {
    const key = await openSecretWrap(w, secret);
    if (!key) continue;
    try {
      const d = createDecipheriv("aes-256-gcm", key, check.subarray(0, 12));
      d.setAAD(checkAad(f.dump));
      d.setAuthTag(check.subarray(12));
      d.final();
      return key;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// Recovery codes: 20 random bytes in RFC 4648 base32 (32 characters), shown in groups of four.
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function newRecoveryCode(): string {
  const bytes = randomBytes(20);
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return out.match(/.{4}/g)?.join("-") ?? out;
}

/** A typed code's 20 bytes: case ignored, spaces and hyphens removed; anything else is not a code. */
function recoveryBytes(code: string): Buffer | undefined {
  const s = code.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z2-7]{32}$/.test(s)) return undefined;
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const ch of s) {
    acc = (acc << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 255);
      bits -= 8;
    }
    acc &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}
