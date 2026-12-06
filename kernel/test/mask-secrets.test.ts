import { test } from "node:test";
import assert from "node:assert/strict";
import { MASK, maskSecrets } from "../src/mask-secrets.ts";

// Built at runtime so the repo's own secret scan never sees a complete credential in this file.
const j = (...p: string[]) => p.join("");
const hits: Record<string, string> = {
  pem: j("-----BEGIN OPENSSH PRIVATE", " KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE", " KEY-----"),
  wireguard: j("Private", "Key = ", "8Qh3Zt0m1pXk9rVw", "2LJdYcFuB7nE4sA6oGtHiKxMq5w="),
  openai: j("sk-", "proj-abcdefghijklmnopqrstuvwxyz0123456789"),
  openrouter: j("sk-", "or-v1-abcdefghijklmnopqrstuvwxyz0123456789"),
  anthropic: j("sk-", "ant-api03-abcdefghijklmnopqrstuvwxyz"),
  github: j("gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"),
  githubPat: j("github", "_pat_", "A1b2C3d4E5".repeat(6)),
  slack: j("xo", "xb-1234567890-abcdefghij"),
  slackApp: j("xa", "pp-1-A0123456789-abcdefghij"),
  aws: j("AK", "IAIOSFODNN7EXAMPLE"),
  google: j("AI", "zaSyA1234567890abcdefghijklmnopqrstu-"),
  jwt: j("ey", "JhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r"),
  telegram: j("123456789:", "AAH-abcdefghijklmnopqrstuvwxyz0123-"),
};

test("each secret pattern is masked inside a sentence", () => {
  for (const [name, v] of Object.entries(hits)) assert.equal(maskSecrets(`here it is ${v} thanks`), `here it is ${MASK} thanks`, name);
});

test("assignments mask the long value and keep the name", () => {
  assert.equal(maskSecrets("password=hunter2hunter2hunter2"), `password=${MASK}`);
  assert.equal(maskSecrets(j("DB_SEC", "RET: \"abcdefghijklmnop", "1234\"")), `DB_SECRET: "${MASK}"`);
  assert.equal(maskSecrets("api_key = abcdefghijklmnopqrst"), `api_key = ${MASK}`);
  assert.equal(maskSecrets("pw: password=`correct horse; battery,staple`"), `pw: password=\`${MASK}\``);
  // A name that only ends in one of the words: the suffix after it doesn't hide the value.
  assert.equal(maskSecrets(j("AWS_SECRET_ACC", "ESS_KEY=", "abcdefghijklmnop", "qrstuvwxyz0123456789")), `AWS_SECRET_ACCESS_KEY=${MASK}`);
  assert.equal(maskSecrets("SECRET_KEY=abcdefghijklmnopqrst"), `SECRET_KEY=${MASK}`);
  assert.equal(maskSecrets("TOKEN_EXPIRES_AT=abcdefghijklmnopqrst"), `TOKEN_EXPIRES_AT=${MASK}`);
});

test("normal text, hashes, ids and short values pass untouched", () => {
  for (const t of [
    "Can we talk tomorrow at 8pm? cc Aria",
    "commit 82fa0cd0a5b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5 merged",
    "sha256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "uuid 123e4567-e89b-12d3-a456-426614174000 and WOR-7241",
    "the token expires soon; password=short",
    "a public key: " + "8Qh3Zt0m1pXk9rVw" + "2LJdYcFuB7nE4sA6oGtHiKxMq5w=",
    "sk-learn and ask-anything are fine",
  ]) assert.equal(maskSecrets(t), t);
});

test("code references and placeholders stay as typed; a real value in the same slot is still masked", () => {
  // An owner asking for `token: ${process.env.GITHUB_TOKEN}` is quoting code, not handing over a credential.
  for (const t of [
    "please use token: ${process.env.GITHUB_TOKEN} in the snippet",
    "please use token: process.env.GITHUB_TOKEN",
    'password: "import.meta.env.PASSWORD"',
    "api_key: config.apiKey",
    "secret: <your-secret-here>",
    "token: {{ .Values.token }}",
    "token: $GITHUB_TOKEN_LONG_NAME",
    "api_key: %GITHUB_TOKEN%",
  ]) assert.equal(maskSecrets(t), t, t);
  // The guard never hides a value: an assignment whose value is a real key is still masked.
  assert.equal(maskSecrets("token=abcdefghijklmnopqrst"), `token=${MASK}`);
  assert.equal(maskSecrets("password: hunter2hunter2hunter2"), `password: ${MASK}`);
});
