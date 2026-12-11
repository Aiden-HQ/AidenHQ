import { expect, test } from "bun:test";
import { join } from "node:path";
import { proposalRefusal } from "../../src/sandbox/index.ts";
import { MASK, maskSecrets, secretIn } from "../../src/sources/index.ts";

// Its own file so it stays in the PR tier: code-push.test.ts as a whole is too slow for it, and a module file it never
// scanned merged with a credential-shaped name.
test("the proposal credential check: literals refused, references and the modules' own files pass, in linear time", async () => {
  const base = "a".repeat(40);
  // A manifest names its secrets and endpoints in credential-named fields; code names them in property reads.
  expect(proposalRefusal({ name: "hubspot", base, files: { "manifest.yaml": await Bun.file(join(import.meta.dir, "../../modules/hubspot/manifest.yaml")).text() }, plan: "x" })).toBeUndefined();
  for (const lit of [`const password = "correct_horse_battery";`, "secret: slack_live_bot_token_value", `token = "AbCdEfGh.IjKlMnOpQr"`, `Authorization: Bearer ${"q".repeat(24)}`]) expect(secretIn(lit)).toBe(true);
  for (const ref of ["token = page.nextPageToken", "Token: z.string().optional()", "secret: ${process.env.X}", `token: "{{ .Values.token }}"`]) expect(secretIn(ref)).toBe(false);
  // In a manifest only the fields that name a secret or an endpoint are exempt, quoted or not; a setting's default holds its value.
  const kit = (extra: string) => proposalRefusal({ name: "kit", base, files: { "manifest.yaml": `protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: kit\ntitle: K\ndescription: K.\n${extra}` }, plan: "x" })?.why ?? "";
  expect(kit("settings:\n  hub:\n    default:\n      secret: Hunter2Hunter2Hunter2\n")).toContain("credential");
  expect(kit("settings:\n  hub:\n    default:\n      password: 1234567890123456\n")).toContain("credential");
  expect(kit("# token: Hunter2Hunter2Hunter2\n")).toContain("credential");
  expect(kit("settings:\n  hub:\n    default:\n      password: |\n        Hunter2Hunter2Hunter2\n")).toContain("credential");
  expect(kit("secrets:\n  service_api_token:\n    header: authorization\n    hosts: [api.example.com]\n")).toBe("");
  expect(kit("settings:\n  hub:\n    default:\n      token_usage: Show the monthly usage\n")).not.toContain("credential");
  expect(kit(`connections:\n  c:\n    transport:\n      auth:\n        secret: "telegram_notify_bot_token"\n        oauth:\n          endpoints:\n            token: "https://oauth2.googleapis.com/token"\n`)).not.toContain("credential");
  expect(kit("connections:\n  c:\n    transport:\n      auth:\n        oauth:\n          endpoints:\n            token: https://u:Hunter2Hunter2Hunter2@h.io/t\n")).toContain("credential");
  for (const f of new Bun.Glob("modules/*/**/*.{ts,yaml,md,json}").scanSync({ cwd: join(import.meta.dir, "../.."), onlyFiles: true })) {
    if (f.includes("node_modules")) continue;
    const text = await Bun.file(join(import.meta.dir, "../..", f)).text();
    const name = f.split("/")[1] ?? "";
    const why = f.endsWith("/manifest.yaml") ? (proposalRefusal({ name, base, files: { "manifest.yaml": text }, plan: "x" })?.why ?? "") : secretIn(text) ? "credential" : "";
    expect([f, why.includes("credential")]).toEqual([f, false]);
  }
  const fill = (unit: string) => unit.repeat(Math.ceil(400_000 / unit.length));
  const started = performance.now();
  for (const text of [fill("x-"), fill("token-"), fill("a="), `token${" ".repeat(400_000)}`, fill("eyJaaaaaaaa-"), `Bearer${" ".repeat(400_000)}`]) secretIn(text);
  expect(performance.now() - started).toBeLessThan(2_000);
});

test("the tape scrubber masks an assignment after a long hyphenated run in linear time", () => {
  const value = "x1y2z3".repeat(4);
  const t = Date.now();
  expect(maskSecrets(`${"token-".repeat(11_000)} api_key="${value}"`)).toBe(`${"token-".repeat(11_000)} api_key="${MASK}"`);
  expect(Date.now() - t).toBeLessThan(2000);
});
