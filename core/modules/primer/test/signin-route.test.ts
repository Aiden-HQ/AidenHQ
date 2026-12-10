// Primer's OAuth server accepts only claude.ai and loopback callbacks, so its sign-in always returns to the loopback address,
// even when the board has an https name and the browser is on it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolveRoute, SIGNIN_LOOPBACK } from "../../../src/modhost/route.ts";

test("primer's sign-in takes the loopback route", () => {
  const doc = Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { signins: { id: string; route: { loopback_only?: boolean; https_only?: boolean } }[] };
  const signin = doc.signins.find((s) => s.id === "primer");
  expect(signin?.route.loopback_only).toBe(true);
  const board = new URL("https://agents.example-tail.ts.net");
  expect(resolveRoute({ redirect: "loopback", board, host: board.host, signedBefore: false })).toMatchObject({ via: "loopback", origin: SIGNIN_LOOPBACK });
});
