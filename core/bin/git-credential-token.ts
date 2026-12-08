#!/usr/bin/env bun
// The module fetch's git credential helper: the kernel hands the credential it minted for an owned repository (CodeHost.as)
// through AIDENHQ_GIT_TOKEN in git's environment. It answers github.com only, and only a `get`.
import { readFileSync } from "node:fs";

if (process.argv[2] === "get") {
  const input = Object.fromEntries(
    readFileSync(0, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  const token = process.env.AIDENHQ_GIT_TOKEN ?? "";
  if (input.protocol === "https" && input.host === "github.com" && token) process.stdout.write(`username=x-access-token\npassword=${token}\n`);
}
