import { expect, test } from "bun:test";
import { hostMatches, settingProblem, teammateNameProblem, urlProblem } from "../src/setting-checks.ts";
import type { ValueDecl } from "../src/setting-checks.ts";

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

// The rules the kernel refuses a save by and the Board form checks before Save: [declaration, value, why or null].
const decl = (d: Record<string, unknown>) => d as ValueDecl;
const CASES: [Record<string, unknown>, unknown, string | null][] = [
  [{ type: "number", min: 0, exclusiveMin: true, max: 100_000 }, 0, "a number above 0 and at most 100,000"],
  [{ type: "number", whole: true }, 2.5, "a whole number"],
  [{ type: "number", whole: true }, "7", "a number"],
  [{ min: 1 }, 3, null],
  [{ type: "string", values: ["12h", "24h"] }, "13h", "one of 12h, 24h"],
  [{ type: "string", values: ["12h", "24h"] }, "24h", null],
  [{ type: "array", values: ["a", "b"] }, ["a", "c"], "one of a, b"],
  [{ type: "string", pattern: "^https://" }, "http://x", "a value like ^https://"],
  [{ type: "string", pattern: "^x$" }, "", null],
  [{ type: "array", pattern: "^[a-z]+$" }, ["slack", true], "a list of text matching ^[a-z]+$"],
  [{ type: "array", pattern: "^[a-z]+$" }, ["slack", "NO"], "a value like ^[a-z]+$"],
  [{ type: "string" }, "costs $5", "plain values only"],
  [{ type: "string" }, "x".repeat(501), "plain values only"],
  [{ type: "string" }, ["a"], "one value, not a list"],
  [{ type: "array" }, "a", "a list"],
  [{ type: "array" }, Array.from({ length: 51 }, () => "a"), "plain values only"],
  [{ type: "boolean" }, "yes", "true or false"],
  [{ type: "boolean" }, true, null],
  [{ type: "string" }, 4, "text"],
  [{ type: "timezone" }, "Asia/Dubai", null],
  [{ type: "timezone" }, "+04:00", "an IANA time zone, such as Asia/Dubai"],
  [{ type: "timezone" }, 4, "an IANA time zone, such as Asia/Dubai"],
  [{ type: "url" }, "https://localhost/x", "a public host name (not an IP address or a local name)"],
  [{ type: "url", host: "*.example.com" }, "https://a.b.example.com/x", null],
  [{ type: "string", max: 10 }, "x".repeat(11), "at most 10 bytes"],
  [{ type: "string", max: 10 }, "ééééé\u0001", "at most 10 bytes"],
  [{ type: "string", max: 10 }, "a\u0001", "text without control characters"],
  [{ type: "string", max: 10 }, 3, "text"],
  [{ type: "object" }, ["x"], "a map"],
  [{ type: "object" }, { "bad key": 1 }, "bad key isn't a key"],
  [{ type: "object" }, { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } }, "at most 8 levels and 2000 values"],
  [{ type: "object" }, { a: "x$" }, "plain text of at most 500 characters, no control characters or $"],
  [{ type: "object" }, { a: [1, null, true], b: "ok" }, null],
  [{ type: "array", entry: "name", pattern: "^[a-z]+$" }, "a", "a list of entries"],
  [{ type: "array", entry: "name", pattern: "^[a-z]+$" }, [{ agent: "x" }], "at most 50 entries, each a name or a map with its name"],
  [{ type: "array", entry: "name", pattern: "^[a-z]+$" }, [{ name: "A" }], "a value like ^[a-z]+$"],
  [{ type: "array", entry: "name", pattern: "^[a-z]+$" }, ["a", { name: "b", agent: "x" }], null],
  [{ type: "string", pattern: "^x$" }, null, null],
];

test("a setting's value is checked by its declaration, one rule for the kernel and the form", () => {
  for (const [d, v, why] of CASES) expect([d, settingProblem(decl(d), v)]).toEqual([d, why]);
});
