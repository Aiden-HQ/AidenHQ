// The service's key files: one per name in its own volume, mode 0600, never returned, and only a private key's shape is accepted.
import { setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(180_000);
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyFiles, keyProblem } from "../src/keys.ts";
import { KEY } from "./host.ts";

test("a key is written 0600 under its name, read back only for a connection, and cleared", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-keys-"));
  const keys = new KeyFiles(dir);
  assert.deepEqual(keys.keysFor("a"), {}, "a key that is not set reads as none");
  keys.set("a", KEY);
  assert.equal(statSync(join(dir, "keys", "a")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(dir, "keys", "a"), "utf8").trim(), KEY.trim());
  assert.equal(keys.keysFor("a").a?.private_key?.trim(), KEY.trim());
  assert.deepEqual(keys.names(), ["a"]);
  keys.clear("a");
  assert.deepEqual(keys.names(), []);
});

test("only a whole private key's shape is accepted, and a name can't leave the keys directory", () => {
  assert.equal(keyProblem(KEY), null);
  assert.match(String(keyProblem("")), /empty/);
  assert.match(String(keyProblem("hello")), /not a private key/);
  assert.match(String(keyProblem(`${KEY}${"x".repeat(5000)}`)), /longer than/);
  const keys = new KeyFiles(mkdtempSync(join(tmpdir(), "sm-keys-")));
  for (const name of ["../x", "a/b", "A", "", ".hidden"]) assert.throws(() => keys.set(name, KEY), /key name/);
});
