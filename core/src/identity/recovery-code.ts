// The owner's recovery code (docs/design/master-key.md): 20 random bytes in RFC 4648 base32, shown in groups of four. It wraps the
// vault's data key for an owner who signs in through an identity provider; only its digest is kept until the owner types it back.
import { createHash, randomBytes } from "node:crypto";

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
export function recoveryBytes(code: string): Buffer | undefined {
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

/** A pending code's stored digest: of its decoded bytes, so confirmation accepts the same spellings restore does. */
export const recoveryDigest = (code: string): string | undefined => {
  const b = recoveryBytes(code);
  return b ? createHash("sha256").update(b).digest("hex") : undefined;
};
