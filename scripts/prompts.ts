// Shared prompt sections live in scripts/prompts/<name>.md, wrapped at ~120 chars so concurrent edits merge; a section is its file unwrapped (newline in a paragraph = space, "- " starts a list item with indented continuation, blank line = paragraph break).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = join(dirname(fileURLToPath(import.meta.url)), "prompts");

const unwrap = (text: string) => text.replace(/\n$/, "").split("\n\n").map((block) => block.split("\n").reduce((out: string, line: string) => (out === "" ? line : line.startsWith("- ") ? `${out}\n${line}` : `${out} ${line.trimStart()}`), "")).join("\n\n");

/** A section from any markdown file written in that style (the repo's GLOSSARY.md is one). */
export const sectionOf = (file: string, tail = "\n") => `\n\n${unwrap(readFileSync(file, "utf8"))}${tail}`;
export const section = (name: string, tail = "\n") => sectionOf(join(dir, `${name}.md`), tail);
