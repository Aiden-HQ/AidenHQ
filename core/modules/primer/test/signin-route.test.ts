// Primer's OAuth server takes callbacks only from claude.ai, loopback and one label under its reserved platform domain, so its
// sign-in is loopback_only, lifted by primer_platform_domain (the flows that turn this into the registered redirect are in
// test/flows/signin-matrix.test.ts).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("primer's sign-in is loopback_only unless the board is under primer_platform_domain, at Primer's callback path", () => {
  const doc: unknown = Bun.YAML.parse(readFileSync(new URL("../manifest.yaml", import.meta.url), "utf8"));
  expect(doc).toMatchObject({
    signins: [{ id: "primer", callback_path: "/primer/callback", route: { loopback_only: true, callback_under: "primer_platform_domain" } }],
    settings: { primer_platform_domain: { default: "" } },
  });
});
