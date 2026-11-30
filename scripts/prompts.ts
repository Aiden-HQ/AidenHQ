// Shared prompt sections live in scripts/prompts/<name>.md, wrapped at ~120 chars so concurrent edits merge; a section is its file unwrapped (newline in a paragraph = space, "- " starts a list item with indented continuation, blank line = paragraph break).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "prompts");

export const unwrap = (text: string) => text.replace(/\n$/, "").split("\n\n").map((block) => block.split("\n").reduce((out: string, line: string) => (out === "" ? line : line.startsWith("- ") ? `${out}\n${line}` : `${out} ${line.trimStart()}`), "")).join("\n\n");

export const section = (name: string, tail = "\n") => `\n\n${unwrap(readFileSync(join(dir, `${name}.md`), "utf8"))}${tail}`;
