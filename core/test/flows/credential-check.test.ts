import { expect, test } from "bun:test";
import { join } from "node:path";
import { proposalRefusal } from "../../src/sandbox/index.ts";
import { MASK, maskLog, maskOwnerText, secretIn } from "../../src/kinds/index.ts";
import { VENDOR_TOKEN_SAMPLES } from "../vendor-tokens.ts";

// Its own file so it stays in the PR tier: code-push.test.ts as a whole is too slow for it, and a module file it never
// scanned merged with a credential-shaped name.
test("the proposal credential check: literals refused, references and the modules' own files pass, in linear time", async () => {
  const base = "a".repeat(40);
  // A manifest names its secrets and endpoints in credential-named fields; code names them in property reads.
  expect(proposalRefusal({ name: "hubspot", base, files: { "manifest.yaml": await Bun.file(join(import.meta.dir, "../../modules/hubspot/manifest.yaml")).text() }, plan: "x" })).toBeUndefined();
  for (const lit of [`const password = "correct_horse_battery";`, "secret: slack_live_bot_token_value", `token = "AbCdEfGh.IjKlMnOpQr"`, `Authorization: Bearer ${"q".repeat(24)}`]) expect(secretIn(lit)).toBe(true);
  for (const ref of ["token = page.nextPageToken", "Token: z.string().optional()", "secret: ${process.env.X}", `token: "{{ .Values.token }}"`]) expect(secretIn(ref)).toBe(false);
  // In a manifest only the fields that name a secret or an endpoint are exempt, quoted or not; a setting's default holds its value.
  const kit = (extra: string) => proposalRefusal({ name: "kit", base, files: { "manifest.yaml": `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: K\ndescription: K.\n${extra}` }, plan: "x" })?.why ?? "";
  expect(kit("settings:\n  hub:\n    default:\n      secret: Hunter2Hunter2Hunter2\n")).toContain("credential");
  expect(kit("settings:\n  hub:\n    default:\n      password: 1234567890123456\n")).toContain("credential");
  expect(kit("# token: Hunter2Hunter2Hunter2\n")).toContain("credential");
  expect(kit("settings:\n  hub:\n    default:\n      password: |\n        Hunter2Hunter2Hunter2\n")).toContain("credential");
  expect(kit("secrets:\n  service_api_token:\n    header: authorization\n    hosts: [api.example.com]\n")).toBe("");
  expect(kit("settings:\n  hub:\n    default:\n      token_usage: Show the monthly usage\n")).not.toContain("credential");
  expect(kit(`connections:\n  c:\n    transport:\n      auth:\n        secret: "telegram_notify_bot_token"\n        kind: oauth\n        endpoints:\n          token: "https://oauth2.googleapis.com/token"\n`)).not.toContain("credential");
  expect(kit("connections:\n  c:\n    transport:\n      auth:\n        kind: oauth\n        endpoints:\n          token: https://u:Hunter2Hunter2Hunter2@h.io/t\n")).toContain("credential");
  for (const f of new Bun.Glob("modules/*/**/*.{ts,yaml,md,json}").scanSync({ cwd: join(import.meta.dir, "../.."), onlyFiles: true })) {
    if (f.includes("node_modules")) continue;
    const text = await Bun.file(join(import.meta.dir, "../..", f)).text();
    const name = f.split("/")[1] ?? "";
    const why = f.endsWith("/manifest.yaml") ? (proposalRefusal({ name, base, files: { "manifest.yaml": text }, plan: "x" })?.why ?? "") : secretIn(text) ? "looks like a credential" : "";
    // A shipped manifest is refused as a proposal for what only the release may declare: that is not a literal found in it.
    expect([f, why.includes("looks like a credential")]).toEqual([f, false]);
  }
  const fill = (unit: string) => unit.repeat(Math.ceil(400_000 / unit.length));
  const started = performance.now();
  for (const text of [fill("x-"), fill("token-"), fill("a="), `token${" ".repeat(400_000)}`, fill("eyJaaaaaaaa-"), `Bearer${" ".repeat(400_000)}`]) secretIn(text);
  expect(performance.now() - started).toBeLessThan(2_000);
});

// One corpus through every strength: owner text (high-signal, placeholders kept), a run log, and the tape scrubber (its frozen
// token list keys the recordings: a Slack token's `_` tail is not one of its shapes).
const V = "x1y2z3".repeat(4);
const JWT = `eyJ${"hbGci".repeat(3)}.eyJ${"zdWIi".repeat(3)}.${"sIgN_".repeat(3)}`;
const AHQ = VENDOR_TOKEN_SAMPLES.find((t) => t.startsWith("ahq")) ?? "";
const M = MASK;
test("one corpus through every masking strength: owner text, a run log, the tape", () => {
  const rows: [input: string, owner: string, log: string, tape: string][] = [
    [`use ghp_${"a1B2c3D4e5".repeat(4)} now`, `use ${M} now`, `use ${M} now`, `use ${M} now`],
    [`xoxb-${"1234567890ab_".repeat(3)}`, M, M, `${M}_${"1234567890ab_".repeat(2)}`],
    [`password=${V}`, `password=${M}`, `password=${M}`, `password=${M}`],
    ["password=hunter2", "password=hunter2", "password=hunter2", "password=hunter2"],
    [`"api_key": "${V}" and AWS_SECRET_ACCESS_KEY=${V}`, `"api_key": "${M}" and AWS_SECRET_ACCESS_KEY=${M}`, `"api_key": "${M}" and AWS_SECRET_ACCESS_KEY=${M}`, `"api_key": "${M}" and AWS_SECRET_ACCESS_KEY=${M}`],
    [`{"password":"hunter2","user":"a"}`, `{"password":"hunter2","user":"a"}`, `{"password":"${M}","user":"a"}`, `{"password":"${M}","user":"a"}`],
    [`{\\"token\\":\\"${V}\\"}`, `{\\"token\\":\\"${V}\\"}`, `{\\"token\\":\\"${M}\\"}`, `{\\"token\\":\\"${M}\\"}`],
    [`Authorization: Bearer ${"q".repeat(24)}`, `Authorization: Bearer ${"q".repeat(24)}`, `Authorization: Bearer ${M}`, `Authorization: Bearer ${M}`],
    ["https://x.io/f?sig=abc123&id=7", "https://x.io/f?sig=abc123&id=7", `https://x.io/f?sig=${M}&id=7`, `https://x.io/f?sig=${M}&id=7`],
    ["token: ${process.env.GITHUB_TOKEN}", "token: ${process.env.GITHUB_TOKEN}", `token: ${M}`, `token: ${M}`],
    ["password: <your-password-here>", "password: <your-password-here>", `password: ${M}`, `password: ${M}`],
    ["api_key: config.apiKey", "api_key: config.apiKey", "api_key: config.apiKey", "api_key: config.apiKey"],
    // Only a placeholder is kept in owner text: a property read or a quoted name is masked like any value.
    ["token = page.nextPageTokenValue", `token = ${M}`, `token = ${M}`, `token = ${M}`],
    [`password: "process.env.PASSWORD_X"`, `password: "${M}"`, `password: "${M}"`, `password: "${M}"`],
    [`password: "!@#%^&*()!@#%^&*()"`, `password: "${M}"`, `password: "${M}"`, `password: "${M}"`],
    // An escaped quote never ends a quoted value early (the tape is frozen).
    [String.raw`{"password":"abcdefghijklmnop\"qrstuv"}`, `{"password":"${M}"}`, `{"password":"${M}"}`, `{"password":"${M}"qrstuv"}`],
    [`password: "abcd Bearer ${"q".repeat(20)}"`, `password: "${M}"`, `password: "${M}"`, `password: "${M}"`],
    ["https://u:pw1@db.io/x?sig=ab@evil.io&k=1", "https://u:pw1@db.io/x?sig=ab@evil.io&k=1", `https://u:${M}@db.io/x?sig=${M}&k=1`, `https://u:pw1@db.io/x?sig=${M}&k=1`],
    // A quoted password holding a token is masked whole (the tape keeps a partial mask).
    [`password: "pre-${AHQ}-post"`, `password: "${M}"`, `password: "${M}"`, `password: "pre-${M}"`],
    [JWT, M, M, M],
    [`x-${JWT}`, `x-${M}`, `x-${M}`, `x-${M}`],
  ];
  expect(rows.map(([input]) => [input, maskOwnerText(input), maskLog(input), maskLog(input, { tape: true })])).toEqual(rows);
});

test("every strength masks long hyphenated and JWT-shaped runs in linear time", () => {
  const value = "x1y2z3".repeat(4);
  const started = performance.now();
  expect(maskLog(`${"token-".repeat(11_000)} api_key="${value}"`, { tape: true })).toBe(`${"token-".repeat(11_000)} api_key="${MASK}"`);
  maskOwnerText("token-secret-".repeat(1000));
  // A JWT pattern retried at each `eyJ` of a run is quadratic: 400 KB took 3 s.
  const runs = "eyJaaaaaaaa-".repeat(34_000);
  for (const mask of [maskOwnerText, (t: string) => maskLog(t), (t: string) => maskLog(t, { tape: true })]) expect(mask(`${runs} ${JWT}`)).toBe(`${runs} ${MASK}`);
  expect(performance.now() - started).toBeLessThan(2_000);
});
