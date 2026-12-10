// The review post's layout (src/post.ts): header with model and effort, risk line, a findings table linking each comment's diff line, the commands block on a first review, and findings that lead with their failure scenario.
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { modelName, render, whyOf, type Stored } from "../src/post.ts";

const base = { repo: "acme/api", number: 7, head: "a".repeat(40), run: "cr-1", partial: null, gated: true };
const imp = (id: string, path: string, line: number, why = "The cache is read twice.\nFailure scenario: Two requests at once both create the row and the second fails with a duplicate key."): Stored => ({ id, severity: "important", path, line, title: `Fix ${id} | now`, why, evidence: "" });

test("the summary names the model, the risk, a table of findings and the footer", () => {
  const { body, comments } = render({ ...base, model: "~openai/gpt-6.2-sol", effort: "medium", tier: "sensitive", tierWhy: "touches core/AGENTS.md", first: true }, [{ ...imp("f1", "src/a.ts", 10), place: "line" }, imp("f2", "src/off.ts", 3), { ...imp("n1", "src/a.ts", 10), severity: "nit" }]);
  expect(body).toContain("### Aiden review · GPT 6.2 Sol (medium)");
  expect(body).toContain("Risk: 🟠 **Sensitive** · touches core/AGENTS.md");
  expect(body).toContain("🔴 2 important · **blocks the merge**");
  expect(body).toContain("| | Finding | Where |");
  // The row of a finding with a line comment links the file's diff line; a finding off the diff is a plain row, explained below.
  const anchor = createHash("sha256").update("src/a.ts").digest("hex");
  expect(body).toContain(`| 🔴 | [Fix f1 \\| now](https://github.com/acme/api/pull/7/files#diff-${anchor}R10) | \`a.ts:10\` |`);
  expect(body).toContain("| 🔴 | Fix f2 \\| now | `off.ts:3` |");
  expect(body).toContain("fixed: f2 what changed");
  expect(body).not.toContain("fixed: f1 what changed");
  expect(body).toContain("<details><summary>Commands</summary>");
  expect(body).toContain("<sub>`aaaaaaa` · whole PR</sub>");
  expect(comments).toHaveLength(1);
});

test("a later review has no commands block, and an incremental one names its base", () => {
  const { body } = render({ ...base, model: "m/x", effort: "low", first: false, since: "b".repeat(40) }, []);
  expect(body).not.toContain("Commands");
  expect(body).not.toContain("Risk:");
  expect(body).toContain("changes since `bbbbbbb`");
  expect(body).toContain("✅ No important findings");
});

test("a finding leads with its failure scenario, not the mechanism", () => {
  const f = { ...imp("f1", "src/a.ts", 10), place: "line" as const };
  expect(whyOf(f.why)).toBe("Failure scenario: Two requests at once both create the row and the second fails with a duplicate key.");
  const { comments } = render(base, [f]);
  expect(comments![0]!.body).toContain("Failure scenario: Two requests");
  expect(comments![0]!.body).not.toContain("cache is read twice");
  // No scenario line: the text stays as given.
  expect(whyOf("Only reasoning.")).toBe("Only reasoning.");
});

test("model names read as words", () => {
  expect(modelName("~deepseek/deepseek-flash-latest")).toBe("DeepSeek Flash");
  expect(modelName("anthropic/claude-haiku-5.5")).toBe("Haiku 5.5");
});

test("a finding sits where the review run placed it: on its line, on its file, or in the body; each comment says how to answer", () => {
  const { body, comments } = render(base, [{ ...imp("f1", "src/a.ts", 10), place: "line" }, { ...imp("f2", "src/a.ts", 40), place: "file" }, imp("f3", "src/off.ts", 3)]);
  expect(comments!.map((c) => ({ finding: c.finding, path: c.path, line: c.line }))).toEqual([{ finding: "f1", path: "src/a.ts", line: 10 }, { finding: "f2", path: "src/a.ts", line: undefined }]);
  for (const c of comments!) expect(c.body).toContain("Reply here to answer: `fixed: what changed`");
  // The table links a line comment to its line and a file comment to its file; only the finding off the diff is explained below.
  const anchor = createHash("sha256").update("src/a.ts").digest("hex");
  expect(body).toContain(`(https://github.com/acme/api/pull/7/files#diff-${anchor}R10)`);
  expect(body).toContain(`(https://github.com/acme/api/pull/7/files#diff-${anchor})`);
  expect(body).toContain("fixed: f3 what changed");
  expect(body).not.toContain("fixed: f2 what changed");
});
