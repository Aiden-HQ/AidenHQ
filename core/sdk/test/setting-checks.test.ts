import { expect, test } from "bun:test";
import { hostMatches, teammateNameProblem, urlProblem } from "../src/setting-checks.ts";

const SHAPE = "a name is 1 to 24 letters, digits, spaces or -, at most 4 words";

test("a teammate name's shape", () => {
  for (const bad of ["", " Aiden", "Aiden ", "Two  spaces", "9lives", "a".repeat(25), "one two three four five", "no_underscore", 7]) expect(teammateNameProblem(bad, "k", {})).toBe(SHAPE);
  for (const ok of ["Aiden", "A", "a".repeat(24), "Open Loops", "one two three four", "Dev-Ops 2"]) expect(teammateNameProblem(ok, "k", {})).toBeUndefined();
});

test("a teammate name collides with another agent's name, handle or key, never its own", () => {
  const agents = { scout: { name: "Open Loops" }, "chief-of-staff": { name: "Aiden" }, me: { name: "Mine" } };
  expect(teammateNameProblem("open loops", "me", agents)).toBe("open loops is already an agent's name");
  expect(teammateNameProblem("OpenLoops", "me", agents)).toBe("OpenLoops is already an agent's name");
  expect(teammateNameProblem("Chief of Staff", "me", agents)).toBe("chief of staff is an agent's key");
  expect(teammateNameProblem("Mine", "me", agents)).toBeUndefined();
});

test("a teammate name is not a word tasks read as the owner or the caller", () => {
  for (const n of ["Owner", "me", "SELF", "User"]) expect(teammateNameProblem(n, "k", {})).toContain("is a word tasks use");
});

test("one host reading, two policies: a credential's host is one label and its port, a URL setting's any subdomain", () => {
  expect(hostMatches("*.clickhouse.cloud", "mcp.clickhouse.cloud", "")).toBe(true);
  expect(hostMatches("*.clickhouse.cloud", "a.b.clickhouse.cloud", "")).toBe(false);
  expect(hostMatches("*.clickhouse.cloud", "clickhouse.cloud", "")).toBe(false);
  expect(hostMatches("API.example.com:8443", "api.example.com", "8443")).toBe(true);
  expect(hostMatches("api.example.com:8443", "api.example.com", "")).toBe(false);
  expect(urlProblem("https://mcp.clickhouse.cloud/mcp", "*.clickhouse.cloud")).toBeNull();
  expect(urlProblem("https://a.b.clickhouse.cloud/mcp", "*.clickhouse.cloud")).toBeNull();
  expect(urlProblem("https://clickhouse.cloud/mcp", "*.clickhouse.cloud")).toContain("the host must be");
  expect(urlProblem("https://api.example.com/mcp", "api.example.com:443")).toContain("the host must be");
});
