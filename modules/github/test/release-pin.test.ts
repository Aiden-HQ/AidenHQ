// The release train's instance.yaml bump (service/src/release.ts bumpInstance): an instance repo's file may carry LF or CRLF line
// endings, and the train's shared bump must move the `product:` pin in either, leaving every other byte as it was. A CRLF file
// split on "\n" alone leaves a trailing `\r` the pin line doesn't match, so the automatic bump fails forever.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bumpInstance } from "../service/src/release.ts";

const OLD = "a".repeat(40), NEW = "b".repeat(40);

test("bumpInstance moves the pin in an LF instance.yaml, keeping every other byte", () => {
  const text = `product: ${OLD}\nmodules: [core]\nnotes: keep me # untouched\n`;
  assert.equal(bumpInstance(text, { product: NEW }), `product: ${NEW}\nmodules: [core]\nnotes: keep me # untouched\n`);
});

test("bumpInstance moves the pin in a CRLF instance.yaml, keeping its CRLF endings", () => {
  const text = `product: ${OLD}\r\nmodules: [core]\r\nnotes: keep me # untouched\r\n`;
  assert.equal(bumpInstance(text, { product: NEW }), `product: ${NEW}\r\nmodules: [core]\r\nnotes: keep me # untouched\r\n`);
});

test("bumpInstance keeps a CRLF file's trailing comment, quotes and spacing on the pin line", () => {
  const text = `product: "${OLD}" # the release\r\nmodules: [core]\r\n`;
  assert.equal(bumpInstance(text, { product: NEW }), `product: "${NEW}" # the release\r\nmodules: [core]\r\n`);
});

test("bumpInstance still refuses a file with no plain pin, LF or CRLF", () => {
  assert.throws(() => bumpInstance("product: release\n", { product: NEW }), /not one/);
  assert.throws(() => bumpInstance("product: release\r\n", { product: NEW }), /not one/);
  assert.throws(() => bumpInstance(`product: ${OLD}\r\nproduct: ${OLD}\r\n`, { product: NEW }), /not one/);
});
