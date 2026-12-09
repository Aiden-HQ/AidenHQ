// The service's private keys: one file per key name in its own data volume, mode 0600, written atomically. A key is read only when a
// connection opens, never logged, returned or copied anywhere else; the module's worker and Postgres never hold one.
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Keys } from "./ssh.ts";

const KEY_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MAX_KEY = 4096;

/** Why a pasted value is not a private key the transport can use, or null. Only its shape is read: never echoed. */
export function keyProblem(value: string): string | null {
  const v = value.trim();
  if (!v) return "the key is empty";
  if (v.length > MAX_KEY) return `the key is longer than ${MAX_KEY} characters`;
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[\s\S]*\r?\n-----END [A-Z ]*PRIVATE KEY-----$/.test(v)) return "that is not a private key: paste the whole key file, from its BEGIN line to its END line";
  return null;
}

export class KeyFiles {
  private readonly dir: string;
  constructor(stateDir: string) {
    this.dir = join(stateDir, "keys");
  }
  private path(name: string): string {
    if (!KEY_NAME.test(name)) throw new Error("a key name is lowercase letters, digits, _ and -, up to 63 characters");
    return join(this.dir, name);
  }
  names(): string[] {
    try {
      return readdirSync(this.dir).filter((n) => KEY_NAME.test(n)).sort();
    } catch {
      return [];
    }
  }
  has(name: string): boolean {
    return this.names().includes(name);
  }
  set(name: string, value: string): void {
    const file = this.path(name);
    const bad = keyProblem(value);
    if (bad) throw new Error(bad);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, `.${randomBytes(6).toString("hex")}`);
    writeFileSync(tmp, `${value.trim()}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }
  /**
   * Makes the key files exactly the owner's map (name to private key, as the kernel sends it from the vault): a key not in it is removed,
   * one that is is written. An entry that is no usable key is left out and named with the reason (never its text).
   */
  replace(map: Record<string, string>): { refused: { key: string; error: string }[] } {
    const refused: { key: string; error: string }[] = [];
    for (const [name, value] of Object.entries(map)) {
      try {
        this.set(name, value);
      } catch (e) {
        refused.push({ key: name, error: e instanceof Error ? e.message : "that is not a usable key" });
      }
    }
    for (const name of this.names()) if (!Object.hasOwn(map, name)) rmSync(this.path(name), { force: true });
    return { refused };
  }
  /** The one-entry map the transport takes: the key a machine names, read now. A missing key is an empty map, which the transport reports as "no private key set". */
  keysFor(name: string): Keys {
    try {
      return { [name]: { private_key: readFileSync(this.path(name), "utf8") } };
    } catch {
      return {};
    }
  }
}
