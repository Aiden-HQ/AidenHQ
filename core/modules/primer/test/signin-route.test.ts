// Primer's OAuth server takes callbacks only from claude.ai and loopback, so its sign-in is declared loopback_only (the flow
// that turns the flag into the registered redirect is tested in test/flows/signin-more.test.ts).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("primer's sign-in is loopback_only", () => {
  const doc = Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8")) as { signins: { id: string; route: { loopback_only?: boolean } }[] };
  expect(doc.signins.find((s) => s.id === "primer")?.route.loopback_only).toBe(true);
});
