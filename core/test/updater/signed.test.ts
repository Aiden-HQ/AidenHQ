// The Sigstore fixture is a real bundle made by the distro's sign-core workflow from a spike branch (its identity names that branch,
// so these tests trust it by an explicit policy); the root is the real public-good root embedded in the updater.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refused, SIGNER_ISSUER, SIGNER_SAN, SIGSTORE_ROOT as root, type Trust, github, readChannel, verifySigned } from "../../src/updater/index.ts";

const dir = join(import.meta.dir, "fixtures/sigstore");
const bundle = readFileSync(join(dir, "stable.json.sigstore.json"));
const plain = readFileSync(join(dir, "stable.json"));
const FIXTURE_SAN = "https://github.com/Aiden-HQ/aidenhq-distro/.github/workflows/sign-core.yml@refs/heads/spike/l7-sign-test";
const trust = (over: Partial<Trust["policy"]> = {}): Trust => ({ root, policy: { subjectAlternativeName: FIXTURE_SAN, extensions: { issuer: SIGNER_ISSUER }, ...over } });

test("a valid bundle returns the signed file's exact bytes", () => {
  expect(Buffer.from(verifySigned(bundle, "stable.json", trust()))).toEqual(plain);
});

test("the production identity refuses a bundle from another ref", () => {
  expect(SIGNER_SAN.test(FIXTURE_SAN)).toBe(false);
  expect(() => verifySigned(bundle, "stable.json")).toThrow(Refused);
});

const tamper = (edit: (b: Record<string, any>) => void): Uint8Array => {
  const b = JSON.parse(bundle.toString("utf8"));
  edit(b);
  return new TextEncoder().encode(JSON.stringify(b));
};
const refused = (bytes: Uint8Array, file = "stable.json", t: Trust = trust()) => {
  try {
    verifySigned(bytes, file, t);
    return "verified";
  } catch (e) {
    return e instanceof Refused ? e.message : `not a refusal: ${String(e)}`;
  }
};

test("every way a bundle can be wrong is a refusal naming the file", () => {
  const not = /^stable\.json is not signed by the AidenHQ release workflow/;
  // The signed statement edited after signing: the envelope's signature no longer holds.
  const statement = JSON.parse(Buffer.from(JSON.parse(bundle.toString("utf8")).dsseEnvelope.payload, "base64").toString("utf8"));
  statement.predicate.text = statement.predicate.text.replace("core-2026.12.21", "core-2026.12.99");
  expect(refused(tamper((b) => { b.dsseEnvelope.payload = Buffer.from(JSON.stringify(statement)).toString("base64"); }))).toMatch(not);
  // Another signer, another issuer, no transparency log entry, no bundle at all.
  expect(refused(bundle, "stable.json", trust({ subjectAlternativeName: "https://github.com/Aiden-HQ/aidenhq-distro/.github/workflows/other.yml@refs/heads/main" }))).toMatch(not);
  expect(refused(bundle, "stable.json", trust({ extensions: { issuer: "https://accounts.example.com" } }))).toMatch(not);
  expect(refused(tamper((b) => { b.verificationMaterial.tlogEntries = []; }))).toMatch(not);
  expect(refused(new TextEncoder().encode("{}"))).toMatch(not);
  expect(refused(new TextEncoder().encode("not json"))).toMatch(not);
  // A genuine bundle served for another file's name.
  expect(refused(bundle, "core-2026.12.20.json")).toMatch(/^core-2026\.12\.20\.json is not signed by the AidenHQ release workflow \(it is for "stable\.json"\)/);
});

test("the channel is read from the real bundle through the GitHub source, and a plain file beside it changes nothing", async () => {
  const get: typeof fetch = Object.assign(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/core/stable.json.sigstore.json")) return new Response(bundle);
    if (url.endsWith("/core/stable.json")) return new Response('{"newest":"core-2026.12.99","stops":[]}');
    return new Response("not found", { status: 404 });
  }, { preconnect: () => {} });
  const source = github(get, { verify: (b, f) => verifySigned(b, f, trust()) });
  expect((await readChannel(source)).newest).toBe(JSON.parse(plain.toString("utf8")).newest);
  // Production's identity does not accept this fixture (it came from a spike branch), so the real check refuses it.
  await expect(readChannel(github(get))).rejects.toBeInstanceOf(Refused);
});

// The updater ships as a `bun build --compile` binary: the verification and the embedded Sigstore root must work inside it, offline.
test("a compiled binary verifies the fixture bundle offline", () => {
  const out = mkdtempSync(join(tmpdir(), "signed-"));
  try {
    const bin = join(out, "verify");
    const build = Bun.spawnSync(["bun", "build", "--compile", join(dir, "verify-entry.ts"), "--outfile", bin], { stderr: "pipe" });
    expect(build.stderr.toString() + build.exitCode).toMatch(/0$/);
    const run = Bun.spawnSync([bin, join(dir, "stable.json.sigstore.json"), "stable.json"], { cwd: out, stdout: "pipe", stderr: "pipe", env: { PATH: "" } });
    expect(run.stderr.toString()).toBe("");
    expect(run.stdout.toString().trim()).toBe(`verified ${plain.length} bytes`);
    expect(Bun.spawnSync([bin, join(dir, "stable.json.sigstore.json"), "other.json"], { cwd: out, stderr: "pipe" }).exitCode).not.toBe(0);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 60_000);
