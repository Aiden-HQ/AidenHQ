import { test } from "node:test";
import assert from "node:assert/strict";
import { MASK, maskSecrets } from "../src/mask-secrets.ts";

const hits: Record<string, string> = {
  pem: "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----",
  wireguard: "PrivateKey = 8Qh3Zt0m1pXk9rVw2LJdYcFuB7nE4sA6oGtHiKxMq5w=",
  openai: "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
  openrouter: "sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789",
  anthropic: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
  github: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  githubPat: `github_pat_${"A1b2C3d4E5".repeat(6)}`,
  slack: "xoxb-1234567890-abcdefghij",
  slackApp: "xapp-1-A0123456789-abcdefghij",
  aws: "AKIAIOSFODNN7EXAMPLE",
  google: "AIzaSyA1234567890abcdefghijklmnopqrstuv",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
  telegram: "123456789:AAH-abcdefghijklmnopqrstuvwxyz01234",
};

test("each secret pattern is masked inside a sentence", () => {
  for (const [name, v] of Object.entries(hits)) assert.equal(maskSecrets(`here it is ${v} thanks`), `here it is ${MASK} thanks`, name);
});

test("assignments mask the long value and keep the name", () => {
  assert.equal(maskSecrets("password=hunter2hunter2hunter2"), `password=${MASK}`);
  assert.equal(maskSecrets('DB_SECRET: "abcdefghijklmnop1234"'), `DB_SECRET: "${MASK}"`);
  assert.equal(maskSecrets("api_key = abcdefghijklmnopqrst"), `api_key = ${MASK}`);
});

test("normal text, hashes, ids and short values pass untouched", () => {
  for (const t of [
    "Can we talk tomorrow at 8pm? cc Aria",
    "commit 82fa0cd0a5b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5 merged",
    "sha256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "uuid 123e4567-e89b-12d3-a456-426614174000 and WOR-7241",
    "the token expires soon; password=short",
    "a public key: 8Qh3Zt0m1pXk9rVw2LJdYcFuB7nE4sA6oGtHiKxMq5w=",
    "sk-learn and ask-anything are fine",
  ]) assert.equal(maskSecrets(t), t);
});
