import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { inOrgs, NUMBERED_REF, numberedIntent, numberedRef, orgOf, repoArg, repoName, repoNumberArgs } from "../src/index.ts";
import { repoValue } from "../src/repo-name.ts";

// The kit's copy, taken from page-kit.js between its markers.
const kit = readFileSync(new URL("../../src/board/page-kit.js", import.meta.url), "utf8");
const kitRepoName = new Function(`${kit.split("// repoName:begin")[1]?.replace(/^.*\n/, "").split("// repoName:end")[0] ?? ""}; return repoName;`)() as (v: unknown) => string | undefined;

const ACCEPT: [string, string][] = [
  ["acme/api", "acme/api"],
  ["  acme/api \n", "acme/api"],
  ["Acme/API.js", "Acme/API.js"],
  ["acme/api/", "acme/api"],
  ["acme/api.git", "acme/api"],
  ["https://github.com/acme/.github", "acme/.github"],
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

// The computer's CLI (core/image/bin/aidenhq) runs the same parser file under bun: its `as_repo` block, taken from between its markers.
const cli = readFileSync(new URL("../../image/bin/aidenhq", import.meta.url), "utf8");
const asRepo = cli.split("# as_repo:begin")[1]?.split("# as_repo:end")[0] ?? "";
const viaCli = (input: string) => {
  const p = Bun.spawnSync(["sh", "-c", `say() { printf '%s\\n' "$*" >&2; }\n${asRepo}\nas_repo "$1"; printf '%s' "$repo"`, "sh", input], { env: { ...process.env, AIDENHQ_REPO_NAME: new URL("../src/repo-name.ts", import.meta.url).pathname } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

test("the computer CLI reads the same forms through the same parser, and refuses the rest with an example", () => {
  for (const [input, want] of ACCEPT) expect(viaCli(input)).toMatchObject({ code: 0, out: want });
  for (const input of REFUSE.filter((x): x is string => typeof x === "string")) {
    const r = viaCli(input);
    expect(r.code).toBe(2);
    expect(r.err).toContain("for example acme/api or https://github.com/acme/api");
  }
});

test("repoValue normalises a repository setting's text or list and leaves what is no repository for its pattern to refuse", () => {
  expect(repoValue(" https://github.com/acme/api/  acme/web.git ")).toBe("acme/api acme/web");
  expect(repoValue("")).toBe("");
  expect(repoValue(["https://github.com/acme/api/pull/1", " acme/web "])).toEqual(["acme/api", "acme/web"]);
  expect(repoValue("https://gitlab.com/acme/api")).toBe("https://gitlab.com/acme/api");
  expect(repoValue(5)).toBe(5);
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

test("the numbered-reference schema pattern reads the same forms as numberedRef", () => {
  const accept = [
    "acme/api#12",
    "  acme/api#12  ",
    "acme/api.git#12",
    "acme/api/#12",
    "https://github.com/acme/api/pull/12",
    "https://github.com/acme/api/pull/12/files?diff=split#top",
    "http://www.github.com/acme/api/issues/7/",
    "github.com/acme/api/pull/12",
    "git@github.com:acme/api.git/pull/12",
    "ssh://git@github.com/acme/api/pull/12",
    "ssh://git@github.com/acme/api#12",
    "ssh://git@github.com:acme/api.git#12",
    "ssh://git@github.com/acme/api/tree/main#12",
    "acme/api/pull/12",
    "acme/api/issues/12/",
    "acme/api#0",
  ];
  for (const input of accept) {
    expect(numberedRef(input), input).toBeDefined();
    expect(NUMBERED_REF.test(input), input).toBe(true);
  }
  const refuse = [
    "acme/api",
    "https://github.com/acme/api",
    "https://github.com/acme/api/tree/main",
    "https://github.com/acme/api#12",
    "https://github.com/acme#12",
    "www.github.com/acme#12",
    "git@github.com:acme/api#12",
    "https://gitlab.com/acme/api/pull/12",
    "https://github.com/./api/pull/12",
    "https://github.com/../api/pull/12",
    "https://github.com/acme/.git/pull/12",
    "https://github.com/acme/api/pull/0",
    "https://github.com/acme/api/pull/08",
    "https://github.com/acme/api/pull/abc",
    "acme/api/pull/08",
    "acme/api/issues",
    "acme/api#",
    "acme/api #12",
  ];
  for (const input of refuse) {
    expect(numberedRef(input), input).toBeUndefined();
    expect(NUMBERED_REF.test(input), input).toBe(false);
  }
});

test("numberedIntent recognizes pull request and issue addresses even when malformed", () => {
  for (const input of ["https://github.com/acme/api/pull/08", "https://github.com/acme/api/pull", "https://github.com/acme/api/issues/0", "https://github.com/acme/api#12", "acme/api#12", "acme/api#abc"]) {
    expect(numberedIntent(input), input).toBe(true);
  }
  for (const input of ["acme/api", "https://github.com/acme/api", "https://github.com/acme/api/tree/main", "https://github.com/acme/api/pulls", "https://gitlab.com/acme/api/pull/12", "", null, 12]) {
    expect(numberedIntent(input), String(input)).toBe(false);
  }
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

test("a repository's org is its owner, case ignored", () => {
  expect(orgOf("Acme/API")).toBe("acme");
  expect(inOrgs("Acme/api", ["ACME", "other"])).toBe(true);
  expect(inOrgs("acme-x/api", ["acme"])).toBe(false);
  expect(inOrgs("acme/api", [])).toBe(false);
});
