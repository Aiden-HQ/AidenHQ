import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { numberedRef, repoArg, repoName, repoNumberArgs } from "../src/index.ts";

// The kit's copy, taken from page-kit.js between its markers.
const kit = readFileSync(new URL("../../src/board/page-kit.js", import.meta.url), "utf8");
const kitRepoName = new Function(`${kit.split("// repoName:begin")[1]?.replace(/^.*\n/, "").split("// repoName:end")[0] ?? ""}; return repoName;`)() as (v: unknown) => string | undefined;

const ACCEPT: [string, string][] = [
  ["acme/api", "acme/api"],
  ["  acme/api \n", "acme/api"],
  ["Acme/API.js", "Acme/API.js"],
  ["acme/api/", "acme/api"],
  ["acme/api.git", "acme/api"],
  ["https://github.com/0xpolygon/bpn-api/", "0xpolygon/bpn-api"],
  ["https://github.com/acme/api", "acme/api"],
  ["http://github.com/acme/api", "acme/api"],
  ["https://www.github.com/acme/api.git", "acme/api"],
  ["HTTPS://GitHub.com/acme/api", "acme/api"],
  ["github.com/acme/api", "acme/api"],
  ["www.github.com/acme/api", "acme/api"],
  ["https://github.com/acme/api/tree/main/src", "acme/api"],
  ["https://github.com/acme/api/tree/feat/x", "acme/api"],
  ["https://github.com/acme/api/pull/12", "acme/api"],
  ["https://github.com/acme/api/pull/12/files?diff=split#top", "acme/api"],
  ["https://github.com/acme/api/issues/7", "acme/api"],
  ["https://github.com/acme/api?tab=readme", "acme/api"],
  ["git@github.com:acme/api.git", "acme/api"],
  ["ssh://git@github.com/acme/api.git", "acme/api"],
];
const REFUSE = ["", "   ", "acme", "acme/", "/api", "acme/api/x", "acme/api/tree/main", "a b/c", "https://gitlab.com/acme/api", "https://github.com.evil.io/acme/api", "git@gitlab.com:acme/api.git", "https://github.com/acme", "https://github.com/acme/api/nonsense", "acme:x/api", "../api", "acme/..", "https://github.com/acme/api/tree/../../evil/repo", "https://github.com/acme/./api", "https://github.com/acme/api/tree/%2e%2e/%2E%2e/evil/repo", "https://github.com/%2e%2e/api", "https://example.com/github.com/acme/api", `${"a".repeat(101)}/x`, 12, null, undefined];

test("repoName reads every form people paste and keeps owner/name as given", () => {
  for (const [input, want] of ACCEPT) {
    expect(repoName(input)).toBe(want);
    expect(kitRepoName(input)).toBe(want);
  }
  for (const input of REFUSE) {
    expect(repoName(input)).toBeUndefined();
    expect(kitRepoName(input)).toBeUndefined();
  }
});

test("numberedRef reads a pull request's or issue's address", () => {
  expect(numberedRef("https://github.com/acme/api/pull/12")).toEqual({ repo: "acme/api", number: 12, kind: "pull" });
  expect(numberedRef("http://www.github.com/acme/api/issues/7/")).toEqual({ repo: "acme/api", number: 7, kind: "issue" });
  expect(numberedRef("git@github.com:acme/api.git")).toBeUndefined();
  expect(numberedRef("acme/api#12")).toEqual({ repo: "acme/api", number: 12, kind: "either" });
  expect(numberedRef("https://github.com/acme/api/tree/main")).toBeUndefined();
  expect(numberedRef("https://gitlab.com/acme/api/pull/1")).toBeUndefined();
  expect(numberedRef("acme/api")).toBeUndefined();
});

test("the argument helpers refuse with an accepted example", () => {
  expect(repoArg(" https://github.com/acme/api/ ")).toBe("acme/api");
  expect(() => repoArg("https://gitlab.com/acme/api")).toThrow(/for example acme\/api or https:\/\/github\.com\/acme\/api/);
  expect(repoNumberArgs({ repo: "acme/api", number: 3 })).toEqual({ repo: "acme/api", number: 3 });
  expect(repoNumberArgs({ repo: "https://github.com/acme/api/pull/12" })).toEqual({ repo: "acme/api", number: 12 });
  expect(repoNumberArgs({ repo: "https://github.com/acme/api/pull/12", number: 12 })).toEqual({ repo: "acme/api", number: 12 });
  expect(() => repoNumberArgs({ repo: "https://github.com/acme/api/pull/12", number: 13 })).toThrow(/#12/);
  expect(() => repoNumberArgs({ repo: "acme/api" })).toThrow(/number/);
  expect(() => repoNumberArgs({ repo: "nope", number: 1 })).toThrow(/for example/);
});
