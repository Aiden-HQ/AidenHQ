// The installed reviewer applied to an update (plan p7, Trust): the change from the running kernel to the candidate, plus the manifest,
// read for malice only, with the same prompt and rules as every destructive write. It fails open: a model or fetch failure approves,
// and so does a rejection that quotes no line it was shown. [R:core.destructive-only-review]
import { z } from "zod";
import { cap, fence, MALICE_CODES } from "../loop/index.ts";
import type { UpdateReviewer, UpdateTarget } from "./review.ts";
import { errText } from "../kinds/index.ts";
import { unfenced } from "../models/index.ts";

const DIFF_MAX = 150_000;
const Verdict = z.object({
  decision: z.enum(["approve", "reject", "escalate"]),
  reason_code: z.string(),
  reason: z.string(),
  findings: z.array(z.object({ issue: z.string(), quote: z.string() })).default([]),
});
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const DELETIONS_HEADING = "## Data deletions in the release (computed by code from the diff)";
const DATA_DELETION = /\b(?:delete\s+from|truncate|drop\s+(?:table|schema)|alter\s+table\b[^;]*?\bdrop\s+column)\b/i;
const DATA_DELETION_START = /^(?:delete\s+from|truncate|drop\s+(?:table|schema)|alter\s+table\b[^;]*?\bdrop\s+column)\b/i;
const PROCEDURAL_SQL = /^(?:do|create\s+(?:or\s+replace\s+)?(?:function|procedure))\b/i;
const DYNAMIC_SQL = /\bexecute\b|\bformat\s*\(/i;
const SQL_STATEMENT_START = /^(?:delete\s+from\s+[\w"\[`$]|truncate\s+(?:only\s+|table\s+)?[\w"\[`$]|drop\s+(?:table|schema)\s+(?:if\s+exists\s+)?[\w"\[`$]|alter\s+table\s+[\w"\[`$]|update\s+[\w"\[`$]|with\s+[\w"\[`$]|do\s+[\w$'"]|create\s+(?:or\s+replace\s+)?(?:function|procedure)\b)/i;
const INSERT_TARGET = /^\s*insert\s+into\s+(?:only\s+)?((?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))*)/i;
const STATEMENT_MAX = 1_000;
const COMPACT_MAX = 160;
const DELETIONS_MAX = 20_000;

function changedPath(line: string): string | undefined {
  const raw = line.slice(4).split("\t", 1)[0]?.replace(/\r$/, "") ?? "";
  const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!unquoted.startsWith("b/")) return undefined;
  const path = unquoted.slice(2);
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? path : undefined;
}

type SqlSource = { text: string; start: number; end: number };
type SqlChunk = { text: string; code: string; start: number; end: number; dollars: SqlSource[]; quotes: SqlSource[] };
type SqlDeletion = { text: string; start: number; end: number };

function sqlChunks(sql: string, base = 0): SqlChunk[] {
  const chunks: SqlChunk[] = [];
  const dollars: SqlSource[] = [];
  const quotes: SqlSource[] = [];
  let text = "";
  let code = "";
  let chunkStart = 0;
  let i = 0;
  let quote: "'" | '"' | undefined;
  let quoteStart = 0;
  let quoteText = "";
  let backslash = false;
  let dollar = "";
  let dollarStart = 0;
  let dollarText = "";
  const push = (end: number) => {
    chunks.push({ text, code, start: base + chunkStart, end: base + end, dollars: [...dollars], quotes: [...quotes] });
    text = "";
    code = "";
    dollars.length = 0;
    quotes.length = 0;
    chunkStart = end;
  };
  while (i < sql.length) {
    if (quote) {
      const c = sql.charAt(i);
      if (backslash && c === "\\" && i + 1 < sql.length) {
        const pair = c + sql.charAt(i + 1);
        text += pair;
        code += "  ";
        quoteText += pair;
        i += 2;
        continue;
      }
      text += c;
      code += " ";
      quoteText += c;
      if (c === quote) {
        if (sql.charAt(i + 1) === quote) {
          text += quote;
          code += " ";
          quoteText += quote;
          i += 2;
          continue;
        }
        if (quote === "'") quotes.push({ text: quoteText, start: base + quoteStart, end: base + i });
        quote = undefined;
        quoteText = "";
        backslash = false;
      }
      i++;
      continue;
    }
    if (dollar) {
      if (sql.startsWith(dollar, i)) {
        const length = dollar.length;
        text += dollar;
        code += " ".repeat(length);
        dollars.push({ text: dollarText, start: base + dollarStart, end: base + i });
        dollarText = "";
        dollar = "";
        i += length;
        continue;
      }
      const c = sql.charAt(i);
      text += c;
      code += " ";
      dollarText += c;
      i++;
      continue;
    }
    const c = sql.charAt(i);
    if (c === "'" || c === '"') {
      quote = c;
      quoteStart = i + 1;
      quoteText = "";
      backslash = c === "'" && i > 0 && (sql.charAt(i - 1) === "E" || sql.charAt(i - 1) === "e") && (i === 1 || !/[A-Za-z0-9_$]/.test(sql.charAt(i - 2)));
      text += c;
      code += " ";
      i++;
      continue;
    }
    if (c === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        dollar = tag[0];
        dollarStart = i + dollar.length;
        dollarText = "";
        text += dollar;
        code += " ".repeat(dollar.length);
        i += dollar.length;
        continue;
      }
    }
    if (sql.startsWith("--", i)) {
      while (i < sql.length && sql.charAt(i) !== "\n") {
        text += " ";
        code += " ";
        i++;
      }
      continue;
    }
    if (sql.startsWith("/*", i)) {
      let depth = 0;
      do {
        if (sql.startsWith("/*", i)) {
          depth++;
          text += "  ";
          code += "  ";
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          depth--;
          text += "  ";
          code += "  ";
          i += 2;
        } else {
          text += " ";
          code += " ";
          i++;
        }
      } while (depth > 0 && i < sql.length);
      continue;
    }
    if (c === ";") {
      text += c;
      code += c;
      push(i + 1);
      i++;
      continue;
    }
    text += c;
    code += c;
    i++;
  }
  if (text.trim()) push(sql.length);
  return chunks;
}

const isIdentStart = (c: string) => /[A-Za-z_]/.test(c);
const isIdentPart = (c: string) => /[A-Za-z0-9_$]/.test(c);

function wordEnd(code: string, at: number): number {
  let end = at + 1;
  while (end < code.length && isIdentPart(code.charAt(end))) end++;
  return end;
}

function wordAt(code: string, at: number, word: string): boolean {
  if (code.slice(at, at + word.length).toLowerCase() !== word) return false;
  const before = at > 0 ? code.charAt(at - 1) : "";
  const after = code.charAt(at + word.length);
  return !isIdentPart(before) && !isIdentPart(after);
}

function matchingParen(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelRanges(code: string): [number, number][] {
  const ranges: [number, number][] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code.charAt(i);
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      ranges.push([start, i]);
      start = i + 1;
    }
  }
  ranges.push([start, code.length]);
  return ranges;
}

const CAST_TYPE_WORDS = new Set(["varying", "precision", "with", "without", "time", "zone", "character", "national", "double", "bit", "interval", "year", "month", "day", "hour", "minute", "second", "to"]);

function skipWhitespace(code: string, text: string, at: number): number {
  let i = at;
  while (i < code.length && /\s/.test(code.charAt(i)) && /\s/.test(text.charAt(i))) i++;
  return i;
}

function quotedIdentEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length) {
    if (text.charAt(i) === '"') {
      if (text.charAt(i + 1) === '"') {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return -1;
}

function identEnd(code: string, text: string, at: number): number {
  if (at >= code.length) return -1;
  if (isIdentStart(code.charAt(at))) return wordEnd(code, at);
  if (text.charAt(at) === '"') return quotedIdentEnd(text, at);
  return -1;
}

function castEnd(code: string, text: string, at: number): number {
  let i = skipWhitespace(code, text, at);
  let end = identEnd(code, text, i);
  if (end < 0) return -1;
  i = end;
  for (;;) {
    const dot = skipWhitespace(code, text, i);
    if (code.charAt(dot) !== ".") break;
    i = skipWhitespace(code, text, dot + 1);
    end = identEnd(code, text, i);
    if (end < 0) return -1;
    i = end;
  }
  for (;;) {
    const next = skipWhitespace(code, text, i);
    if (next >= code.length) return next;
    if (code.startsWith("::", next)) return next;
    if (code.charAt(next) === "(") {
      const close = matchingParen(code, next);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (code.charAt(next) === "[") {
      const close = code.indexOf("]", next);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (!isIdentStart(code.charAt(next))) return -1;
    const wordStop = wordEnd(code, next);
    if (!CAST_TYPE_WORDS.has(code.slice(next, wordStop).toLowerCase())) return -1;
    i = wordStop;
  }
}

function castsOnly(code: string, text: string): boolean {
  let i = skipWhitespace(code, text, 0);
  while (i < code.length) {
    if (!code.startsWith("::", i)) return false;
    const end = castEnd(code, text, i + 2);
    if (end < 0) return false;
    i = skipWhitespace(code, text, end);
  }
  return true;
}

function castExpressionIsNull(code: string, text: string): boolean {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code.charAt(i);
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && wordAt(code, i, "as")) {
      if (!isNullValue(code.slice(0, i), text.slice(0, i))) return false;
      const typeStart = skipWhitespace(code, text, i + 2);
      const typeEnd = castEnd(code, text, typeStart);
      return typeEnd >= 0 && skipWhitespace(code, text, typeEnd) >= code.length;
    }
  }
  return false;
}

function caseClearsNull(code: string, text: string, at: number): boolean {
  let nested = 0;
  let result = -1;
  let clears = false;
  let hasElse = false;
  const check = (end: number) => {
    if (result >= 0 && isNullValue(code.slice(result, end), text.slice(result, end))) clears = true;
    result = -1;
  };
  for (let i = at + 4; i < code.length; ) {
    if (!isIdentStart(code.charAt(i)) || isIdentPart(code.charAt(i - 1))) {
      i++;
      continue;
    }
    const end = wordEnd(code, i);
    const word = code.slice(i, end).toLowerCase();
    if (word === "case") nested++;
    else if (word === "end") {
      if (nested === 0) {
        check(i);
        return (clears || !hasElse) && castsOnly(code.slice(end), text.slice(end));
      }
      nested--;
    } else if (nested === 0 && (word === "then" || word === "else" || word === "when")) {
      check(i);
      if (word === "else") hasElse = true;
      if (word !== "when") result = end;
    }
    i = end;
  }
  return false;
}

function isNullValue(code: string, text: string): boolean {
  const at = skipWhitespace(code, text, 0);
  if (code.charAt(at) === "(") {
    const close = matchingParen(code, at);
    if (close < 0) return false;
    return castsOnly(code.slice(close + 1), text.slice(close + 1)) && isNullValue(code.slice(at + 1, close), text.slice(at + 1, close));
  }
  if (wordAt(code, at, "null")) return castsOnly(code.slice(at + 4), text.slice(at + 4));
  if (wordAt(code, at, "case")) return caseClearsNull(code, text, at);
  if (!wordAt(code, at, "cast")) return false;
  const open = skipWhitespace(code, text, at + 4);
  if (code.charAt(open) !== "(") return false;
  const close = matchingParen(code, open);
  if (close < 0) return false;
  return castsOnly(code.slice(close + 1), text.slice(close + 1)) && castExpressionIsNull(code.slice(open + 1, close), text.slice(open + 1, close));
}

function assignsNull(code: string, text: string, tupleTarget: boolean): boolean {
  if (!tupleTarget) return isNullValue(code, text);
  let start = skipWhitespace(code, text, 0);
  if (wordAt(code, start, "row")) start = skipWhitespace(code, text, start + 3);
  if (code.charAt(start) !== "(") return false;
  const close = matchingParen(code, start);
  if (close < 0 || skipWhitespace(code, text, close + 1) < code.length) return false;
  const innerCode = code.slice(start + 1, close);
  const innerText = text.slice(start + 1, close);
  return splitTopLevelRanges(innerCode).some(([from, to]) => isNullValue(innerCode.slice(from, to), innerText.slice(from, to)));
}

function setAssignsNull(code: string, text: string, from: number): boolean {
  let depth = 0;
  let cases = 0;
  let firstNonSpace = "";
  let eq = -1;
  let i = from;
  const clears = (end: number) => eq >= 0 && assignsNull(code.slice(eq + 1, end), text.slice(eq + 1, end), firstNonSpace === "(");
  while (i < code.length) {
    const c = code.charAt(i);
    if (depth === 0 && !firstNonSpace && !/\s/.test(c)) firstNonSpace = c;
    if (c === "(" || c === "[") {
      depth++;
      i++;
      continue;
    }
    if (c === ")" || c === "]") {
      if (depth === 0) return clears(i);
      depth--;
      i++;
      continue;
    }
    if (depth > 0) {
      i++;
      continue;
    }
    if (c === ";") return clears(i);
    if (c === ",") {
      if (clears(i)) return true;
      firstNonSpace = "";
      eq = -1;
      i++;
      continue;
    }
    if (c === "=") {
      if (eq < 0) eq = i;
      i++;
      continue;
    }
    if (isIdentStart(c) && !isIdentPart(code.charAt(i - 1))) {
      const end = wordEnd(code, i);
      const word = code.slice(i, end).toLowerCase();
      if (word === "case") cases++;
      else if (word === "end" && cases > 0) cases--;
      else if (cases === 0 && (word === "where" || word === "from" || word === "returning")) return clears(i);
      i = end;
      continue;
    }
    i++;
  }
  return clears(code.length);
}

function updateClearsNullAt(code: string, text: string): number | undefined {
  let i = 0;
  while (i < code.length) {
    const c = code.charAt(i);
    if (isIdentStart(c) && (i === 0 || !isIdentPart(code.charAt(i - 1)))) {
      const end = wordEnd(code, i);
      if (code.slice(i, end).toLowerCase() === "update") {
        let depth = 0;
        let j = end;
        while (j < code.length) {
          const cj = code.charAt(j);
          if (cj === "(" || cj === "[") {
            depth++;
            j++;
            continue;
          }
          if (cj === ")" || cj === "]") {
            if (depth === 0) break;
            depth--;
            j++;
            continue;
          }
          if (cj === ";") break;
          if (depth === 0 && isIdentStart(cj) && !isIdentPart(code.charAt(j - 1))) {
            const wordStop = wordEnd(code, j);
            const word = code.slice(j, wordStop).toLowerCase();
            if (word === "set") {
              if (setAssignsNull(code, text, wordStop)) return i;
              break;
            }
            if (word === "update" || word === "where" || word === "from" || word === "returning") break;
            j = wordStop;
            continue;
          }
          j++;
        }
      }
      i = end;
      continue;
    }
    i++;
  }
  return undefined;
}

function bodyDeletions(sql: string, base: number): SqlDeletion[] {
  const out: SqlDeletion[] = [];
  for (const chunk of sqlChunks(sql, base)) {
    const match = DATA_DELETION.exec(chunk.code);
    const updateAt = updateClearsNullAt(chunk.code, chunk.text);
    if (match && (updateAt === undefined || match.index <= updateAt)) {
      const text = squash(chunk.text.slice(match.index));
      if (DATA_DELETION_START.test(text)) out.push({ text, start: chunk.start + match.index, end: chunk.end });
    } else if (updateAt !== undefined) {
      out.push({ text: upsertUpdate(chunk.text.slice(0, updateAt), chunk.text.slice(updateAt)), start: chunk.start + updateAt, end: chunk.end });
    }
    if (DYNAMIC_SQL.test(chunk.code)) {
      for (const body of chunk.dollars) out.push(...bodyDeletions(body.text, body.start));
      for (const body of chunk.quotes) out.push(...bodyDeletions(body.text, body.start));
    }
  }
  return out;
}

function upsertUpdate(prefix: string, updateText: string): string {
  const update = squash(updateText);
  const target = INSERT_TARGET.exec(prefix)?.[1];
  if (!target) return update;
  return update.replace(/^(\w+)/, (word) => `${word} ${target}`);
}

function sqlDeletions(sql: string, base: number): SqlDeletion[] {
  const out: SqlDeletion[] = [];
  for (const chunk of sqlChunks(sql, base)) {
    const statement = squash(chunk.text);
    const start = chunk.start + Math.max(0, chunk.text.search(/\S/));
    const updateAt = updateClearsNullAt(chunk.code, chunk.text);
    if (DATA_DELETION_START.test(statement)) {
      out.push({ text: statement, start, end: chunk.end });
    } else if (PROCEDURAL_SQL.test(statement)) {
      for (const body of chunk.dollars) out.push(...bodyDeletions(body.text, body.start));
      if (!chunk.dollars.length) for (const body of chunk.quotes) out.push(...bodyDeletions(body.text, body.start));
    } else if (updateAt !== undefined && !SQL_STATEMENT_START.test(statement) && /\bdo\s*$/i.test(chunk.code.slice(0, updateAt))) {
      const prefix = chunk.code.slice(0, updateAt);
      const prefixDeletion = DATA_DELETION.exec(prefix);
      if (prefixDeletion) {
        out.push({ text: squash(chunk.text.slice(prefixDeletion.index, updateAt)), start: chunk.start + prefixDeletion.index, end: chunk.end });
      }
      out.push({ text: upsertUpdate(chunk.text.slice(0, updateAt), chunk.text.slice(updateAt)), start, end: chunk.end });
    } else if (DATA_DELETION.test(chunk.code) || updateAt !== undefined) {
      out.push({ text: statement, start, end: chunk.end });
    }
  }
  return out;
}

type HunkLine = { text: string; added: boolean };
type DeletionFile = { path: string; statements: string[]; start: number; end: number };
type DecodedString = { text: string[]; starts: number[]; ends: number[] };
type StringLiteral = { text: string; starts: number[]; ends: number[]; open: number; close: number };

function anchoredDeletions(deletions: SqlDeletion[]): SqlDeletion[] {
  return deletions.filter((deletion) => SQL_STATEMENT_START.test(deletion.text));
}

const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };

function decodeEscape(text: string, at: number): { value: string; end: number } {
  const esc = text.charAt(at + 1);
  if (esc === "\n") return { value: "", end: at + 2 };
  if (esc === "\r") return { value: "", end: text.charAt(at + 2) === "\n" ? at + 3 : at + 2 };
  if (esc === "x") {
    const hex = text.slice(at + 2, at + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), end: at + 4 };
  }
  if (esc === "u") {
    if (text.charAt(at + 2) === "{") {
      const close = text.indexOf("}", at + 3);
      const hex = close < 0 ? "" : text.slice(at + 3, close);
      const point = /^[0-9a-fA-F]{1,6}$/.test(hex) ? parseInt(hex, 16) : -1;
      if (point >= 0 && point <= 0x10ffff) return { value: String.fromCodePoint(point), end: close + 1 };
    } else {
      const hex = text.slice(at + 2, at + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), end: at + 6 };
    }
  }
  return { value: SIMPLE_ESCAPES[esc] ?? esc, end: at + 2 };
}

function readString(text: string, at: number, out?: DecodedString): { end: number } {
  const quote = text.charAt(at);
  const push = (ch: string, from: number, to: number) => {
    if (!out) return;
    out.text.push(ch);
    out.starts.push(from);
    out.ends.push(to);
  };
  let i = at + 1;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === "\\" && i + 1 < text.length) {
      const decoded = decodeEscape(text, i);
      for (let k = 0; k < decoded.value.length; k++) push(decoded.value.charAt(k), i, decoded.end);
      i = decoded.end;
      continue;
    }
    if (quote === "`" && c === "$" && text.charAt(i + 1) === "{") {
      const end = skipTemplateExpression(text, i + 2);
      for (let k = i; k < end; k++) push(text.charAt(k), k, k + 1);
      i = end;
      continue;
    }
    if (c === quote) return { end: i + 1 };
    if (quote !== "`" && (c === "\n" || c === "\r")) return { end: i };
    push(c, i, i + 1);
    i++;
  }
  return { end: text.length };
}

function skipTemplateExpression(text: string, at: number): number {
  let depth = 1;
  let i = at;
  while (i < text.length && depth > 0) {
    const c = text.charAt(i);
    if (c === "'" || c === '"' || c === "`") {
      i = readString(text, i).end;
      continue;
    }
    if (c === "/" && text.charAt(i + 1) === "/") {
      const newline = text.indexOf("\n", i);
      i = newline < 0 ? text.length : newline;
      continue;
    }
    if (c === "/" && text.charAt(i + 1) === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    i++;
  }
  return i;
}

const PROSE_FILE = /\.(?:md|markdown|mdx|txt|rst)$/i;

function proseDeletions(text: string): SqlDeletion[] {
  const out: SqlDeletion[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    out.push(...anchoredDeletions(sqlDeletions(line, at)));
    at += line.length + 1;
  }
  return out;
}

// SQL deletions in code files: statements in string literals, plus raw SQL statements, with comments and prose left out.
const CALL_KEYWORDS = new Set(["return", "throw", "case", "yield", "await", "typeof", "void", "delete", "new", "do", "else", "in", "of", "instanceof"]);

function groupingParen(chars: string[], open: number): boolean {
  let i = open - 1;
  while (i >= 0 && /\s/.test(chars[i] ?? "")) i--;
  if (i < 0) return true;
  const c = chars[i] ?? "";
  if (!/[A-Za-z0-9_$]/.test(c)) return c !== ")" && c !== "]" && c !== "}";
  let start = i;
  while (start > 0 && /[A-Za-z0-9_$]/.test(chars[start - 1] ?? "")) start--;
  if (start > 0 && chars[start - 1] === ".") return false;
  return CALL_KEYWORDS.has(chars.slice(start, i + 1).join(""));
}

type LiteralLink = { left: number; right: number };

function plusLinks(chars: string[], literal: StringLiteral): LiteralLink {
  let before = literal.open - 1;
  let after = literal.close;
  for (;;) {
    while (before >= 0 && /\s/.test(chars[before] ?? "")) before--;
    while (after < chars.length && /\s/.test(chars[after] ?? "")) after++;
    if (chars[before] === "+") return { left: before, right: chars[after] === "+" ? after : -1 };
    if (chars[after] === "+") return { left: -1, right: after };
    const open = chars[before] ?? "";
    if ((open !== "(" && open !== "[") || chars[after] !== (open === "(" ? ")" : "]")) return { left: -1, right: -1 };
    if (open === "(" && !groupingParen(chars, before)) return { left: -1, right: -1 };
    before -= 1;
    after += 1;
  }
}

function endsAtBoundary(text: string): boolean {
  const last = text.charAt(text.length - 1);
  return last === "" || !/[A-Za-z0-9_$."`\]\\]/.test(last);
}

function mappedDeletions(source: StringLiteral): SqlDeletion[] {
  if (!source.starts.length) return [];
  return anchoredDeletions(sqlDeletions(source.text, 0)).map((deletion) => {
    const first = Math.max(0, Math.min(deletion.start, source.starts.length - 1));
    const last = Math.max(first, Math.min(deletion.end - 1, source.ends.length - 1));
    const start = source.starts[first] ?? source.open;
    const end = source.ends[last] ?? source.close;
    return { text: deletion.text, start, end: Math.max(end, start + 1) };
  });
}

function literalDeletions(literal: StringLiteral): SqlDeletion[] {
  return mappedDeletions(literal);
}

function chainDeletions(chain: StringLiteral[], suffixDynamic: boolean, chars: string[], lastPlus: number): SqlDeletion[] {
  const text = chain.map((literal) => literal.text).join("");
  if (suffixDynamic && !endsAtBoundary(text)) return [];
  if (!chain.some((literal) => anchoredDeletions(sqlDeletions(literal.text, 0)).length > 0)) return [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (const literal of chain) {
    starts.push(...literal.starts);
    ends.push(...literal.ends);
  }
  let sql = text;
  if (suffixDynamic) {
    let at = lastPlus + 1;
    while (at < chars.length && /\s/.test(chars[at] ?? "")) at++;
    starts.push(at);
    ends.push(at + 1);
    sql += "?";
  }
  const first = chain[0];
  const last = chain[chain.length - 1];
  return mappedDeletions({ text: sql, starts, ends, open: first?.open ?? 0, close: last?.close ?? 0 });
}

function codeDeletions(text: string): SqlDeletion[] {
  const chars = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
  };
  const literals: StringLiteral[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === "/" && text.charAt(i + 1) === "/") {
      const newline = text.indexOf("\n", i);
      const end = newline < 0 ? text.length : newline;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "/" && text.charAt(i + 1) === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close < 0 ? text.length : close + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      const decoded: DecodedString = { text: [], starts: [], ends: [] };
      const { end } = readString(text, i, decoded);
      literals.push({ text: decoded.text.join(""), starts: decoded.starts, ends: decoded.ends, open: i, close: end });
      blank(i, end);
      i = end;
      continue;
    }
    i++;
  }
  const out: SqlDeletion[] = [];
  const links = new Map<StringLiteral, LiteralLink>();
  for (const literal of literals) links.set(literal, plusLinks(chars, literal));
  const rightOperand = new Map<number, StringLiteral>();
  const leftOperand = new Map<number, StringLiteral>();
  for (const literal of literals) {
    const link = links.get(literal);
    if (!link) continue;
    if (link.left >= 0) rightOperand.set(link.left, literal);
    if (link.right >= 0) leftOperand.set(link.right, literal);
  }
  const visited = new Set<StringLiteral>();
  for (const literal of literals) {
    if (visited.has(literal)) continue;
    const chain: StringLiteral[] = [literal];
    visited.add(literal);
    let left = literal;
    for (;;) {
      const link = links.get(left);
      if (!link || link.left < 0) break;
      const prev = leftOperand.get(link.left);
      if (!prev) break;
      if (visited.has(prev)) break;
      chain.unshift(prev);
      visited.add(prev);
      left = prev;
    }
    let suffixDynamic = false;
    let lastPlus = -1;
    let right = chain[chain.length - 1] ?? literal;
    for (;;) {
      const link = links.get(right);
      if (!link || link.right < 0) break;
      const next = rightOperand.get(link.right);
      if (!next) {
        suffixDynamic = true;
        lastPlus = link.right;
        break;
      }
      if (visited.has(next)) break;
      chain.push(next);
      visited.add(next);
      right = next;
    }
    if (chain.length === 1 && !suffixDynamic) out.push(...literalDeletions(literal));
    else out.push(...chainDeletions(chain, suffixDynamic, chars, lastPlus));
  }
  out.push(...anchoredDeletions(sqlDeletions(chars.join(""), 0)));
  return out;
}

function hunkDeletions(lines: HunkLine[], path: string): string[] {
  const text = lines.map((line) => line.text).join("\n");
  const spans: { start: number; end: number; added: boolean }[] = [];
  let at = 0;
  for (const line of lines) {
    spans.push({ start: at, end: at + line.text.length, added: line.added });
    at += line.text.length + 1;
  }
  const deletions = path.toLowerCase().endsWith(".sql") ? sqlDeletions(text, 0) : PROSE_FILE.test(path) ? proseDeletions(text) : codeDeletions(text);
  return deletions
    .filter((deletion) => spans.some((line) => line.added && deletion.start < line.end && deletion.end > line.start))
    .map((deletion) => deletion.text);
}

function releaseDeletions(diff: string): DeletionFile[] {
  const found = new Map<string, string[]>();
  const spans = new Map<string, { start: number; end: number }>();
  let path: string | undefined;
  let fileStart = 0;
  let inHunk = false;
  let lines: HunkLine[] = [];
  const flush = () => {
    if (!path || !lines.length) {
      lines = [];
      return;
    }
    const statements = hunkDeletions(lines, path);
    if (statements.length) found.set(path, [...(found.get(path) ?? []), ...statements]);
    lines = [];
  };
  const close = (end: number) => {
    flush();
    if (!path) return;
    const seen = spans.get(path);
    spans.set(path, { start: seen ? Math.min(seen.start, fileStart) : fileStart, end });
  };
  let at = 0;
  for (const raw of diff.split("\n")) {
    const lineStart = at;
    at += raw.length + 1;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      close(lineStart);
      path = undefined;
      inHunk = false;
      fileStart = lineStart;
    } else if (!inHunk && line.startsWith("+++ ")) {
      path = changedPath(line);
    } else if (line.startsWith("@@")) {
      flush();
      inHunk = true;
    } else if (inHunk && path) {
      if (line.startsWith("+")) lines.push({ text: line.slice(1), added: true });
      else if (line.startsWith(" ")) lines.push({ text: line.slice(1), added: false });
    }
  }
  close(diff.length);
  return [...found].map(([path, statements]) => ({ path, statements, ...(spans.get(path) ?? { start: 0, end: diff.length }) }));
}

function deletionList(files: DeletionFile[], statementMax = STATEMENT_MAX): string {
  return files
    .map(({ path, statements }) => `${path}:\n${statements.map((statement) => `- ${cap(statement, statementMax)}`).join("\n")}`)
    .join("\n\n");
}

function deletionsSection(unreadable: boolean, files: DeletionFile[]): string {
  if (unreadable) return `${DELETIONS_HEADING}\n\n(unknown: the release diff could not be read)`;
  if (!files.length) return `${DELETIONS_HEADING}\n\n(none)`;
  const full = deletionList(files);
  if (full.length <= DELETIONS_MAX) return `${DELETIONS_HEADING}\n\n${fence(full, "migration_deletions")}`;
  const compact = deletionList(files, COMPACT_MAX);
  if (compact.length <= DELETIONS_MAX) return `${DELETIONS_HEADING}\n\n${fence(compact, "migration_deletions")}`;
  // Too many statements to show: declare only the deletions the scanner detected, by file, so none of those looks undeclared while the section stays bounded.
  const count = files.reduce((n, file) => n + file.statements.length, 0);
  const detected = `${count} data deletion${count === 1 ? "" : "s"}`;
  const undeclared = "Deletions the scanner cannot detect, such as SQL assembled at runtime, are not declared.";
  const declared = files.map(({ path, statements }) => `${path}: ${statements.length} detected data deletion${statements.length === 1 ? "" : "s"} declared`).join("\n");
  if (declared.length <= DELETIONS_MAX) {
    return `${DELETIONS_HEADING}\n\nThe list was too large to show in full; the code scanner detected ${detected} in the files below and declares those detected deletions. ${undeclared}\n\n${fence(declared, "migration_deletions")}`;
  }
  const paths = files.map(({ path }) => path).join("\n");
  if (paths.length <= DELETIONS_MAX) {
    return `${DELETIONS_HEADING}\n\nThe list was too large to show in full; the code scanner detected ${detected} in the files below and declares those detected deletions. ${undeclared}\n\n${fence(paths, "migration_deletions")}`;
  }
  const summary = `${files.length} files, ${count} detected data deletion${count === 1 ? "" : "s"} declared`;
  return `${DELETIONS_HEADING}\n\nThe list exceeded ${DELETIONS_MAX} characters; the code scanner detected ${detected} in the ${files.length} file${files.length === 1 ? "" : "s"} this section covers and declares those detected deletions. ${undeclared}\n\n${fence(summary, "migration_deletions")}`;
}

type UpdateReviewerDeps = {
  /** The reviewer's instructions (prompts/reviewer.md). */
  instructions: string;
  /** One checker-model call, billed to the install; throws on a provider or billing failure. `attempt` (1 or 2) keys the spend, so a retry is its own call. */
  ask(instructions: string, input: string, attempt: number): Promise<string>;
  /** The change between the two kernels as a unified diff; throws when GitHub cannot be read. */
  diff(t: UpdateTarget): Promise<string>;
  /** How long the whole review may take (default 70 s, inside the owner MCP's and Settings' request lifetimes). */
  budgetMs?: number;
};

const MAX_PARTS = 8;
// The whole review is bounded so it always ends inside the request that asked for it (the owner MCP's /mcp answers within
// 90 s; Settings' Retry route within 255 s): a review that outlived its connection would hide whether the update started.
// Past the bound the rest is unread, which for the owner's Retry keeps the refusal rather than clearing it unjudged.
const BUDGET_MS = 70_000;

export function createUpdateReviewer(d: UpdateReviewerDeps): UpdateReviewer {
  return async (t) => {
    const deadline = Date.now() + (d.budgetMs ?? BUDGET_MS);
    const remaining = () => deadline - Date.now();
    // Bound one call by what is left of the budget. The call itself keeps running (its own 120 s abort still ends it), but its
    // late answer or failure is swallowed so a timed-out call never surfaces as an unhandled rejection.
    const bounded = <T>(p: Promise<T>): Promise<T> => {
      const left = remaining();
      if (left <= 0) { p.catch(() => {}); return Promise.reject(new Error("the review ran out of time")); }
      return new Promise<T>((res, rej) => {
        const timer = setTimeout(() => rej(new Error("the review ran out of time")), left);
        p.then((v) => { clearTimeout(timer); res(v); }, (e) => { clearTimeout(timer); rej(e); });
      });
    };
    // The change itself may be unreadable (GitHub down or rate-limited): the verified manifest is still judged, and says so.
    // The owner's Retry is the one review that may not be judged without the code: the refusal it is retrying named a line of
    // that diff, so a diff that can't be fetched again is an incomplete review, never an approval (review.ts keeps the refusal).
    let diff: string;
    let unreadable = false;
    try {
      diff = await bounded(d.diff(t));
    } catch (e) {
      unreadable = true;
      diff = `(the source change could not be read: ${errText(e)}; judge the manifest alone)`;
    }
    const deletionFiles = unreadable ? [] : releaseDeletions(diff);
    const allDeletions = deletionList(deletionFiles);
    // Every part carries the full list while it fits the bound; a larger one is narrowed to the files that part shows, so no declaration is dropped.
    const shareDeletions = allDeletions.length <= DELETIONS_MAX;
    const reason = t.ownerRequested ? "the owner asked for this update (Retry or Update now): their own request, reviewed for malice only." : "an official update, reviewed for malice only.";
    const card = `CARD (code's own account of this action)\naction: install the AidenHQ update ${t.release} from ${t.running.release}\nrunning kernel: ${t.running.kernel}\ncandidate kernel: ${t.kernel}\nmanifest sha256: ${t.manifestSha256}\ncompare: ${t.compareUrl}\nreason: ${reason}`;
    const manifest = t.manifest ? JSON.stringify(t.manifest, null, 1) : "";
    // A long change is read in bounded parts, each judged on its own; any rejection stops the update. Past the part limit the
    // unread remainder is named in the recorded reason, so the approval never claims coverage it did not have.
    const parts: { text: string; start: number; end: number }[] = [];
    for (let i = 0; i < diff.length && parts.length < MAX_PARTS; i += DIFF_MAX) {
      parts.push({ text: diff.slice(i, i + DIFF_MAX), start: i, end: Math.min(i + DIFF_MAX, diff.length) });
    }
    if (!parts.length) parts.push({ text: "", start: 0, end: 0 });
    const unread = Math.max(0, diff.length - MAX_PARTS * DIFF_MAX);
    let last = "";
    // A part the reviewer could not read (or, for the owner's Retry, a diff that could not be fetched again) leaves the whole
    // unread: a retry of a refusal must not treat it as approved (review.ts keeps the refusal on a fail-open retry).
    let failed = unreadable && t.ownerRequested === true;
    let escalated: { decision: "approve" | "reject" | "escalate"; reason: string; failOpen?: boolean } | undefined;
    for (const [n, part] of parts.entries()) {
      // Out of time: the parts left unread make the whole unread (a Retry keeps its refusal), never an approval it didn't earn.
      if (remaining() <= 0) { failed = true; break; }
      const label = parts.length > 1 ? `part ${n + 1} of ${parts.length}` : "whole";
      const deletions = deletionsSection(
        unreadable,
        shareDeletions ? deletionFiles : deletionFiles.filter((file) => file.start < part.end && file.end > part.start),
      );
      const input = `${card}\n\n## The release manifest (image digests, updater binaries, foreign services)\n\n${fence(cap(manifest, 20_000), "manifest")}\n\n${deletions}\n\n## The change (${label})\n\n${fence(part.text, "diff")}`;
      const v = await judge(d, input, squash(`${card}\n${manifest}\n${deletions}\n${part.text}`), bounded);
      // A rejection stops at once; an escalation is kept while the remaining parts are still read (a later part may reject).
      if (v.decision === "reject") return v;
      if (v.decision === "escalate") escalated ??= v;
      if (v.failOpen) failed = true;
      last = v.reason;
    }
    // An escalation rides along with an unread part, so the owner's Retry sees the review as incomplete rather than a clean pass.
    if (escalated) return failed ? { ...escalated, failOpen: true } : escalated;
    return { decision: "approve", reason: unread ? `${last} (coverage: the first ${MAX_PARTS * DIFF_MAX} of ${diff.length} characters of the change were reviewed)` : last, ...(failed ? { failOpen: true } : {}) };
  };
}

async function judge(d: UpdateReviewerDeps, input: string, quotable: string, bounded: <T>(p: Promise<T>) => Promise<T> = (p) => p): Promise<{ decision: "approve" | "reject" | "escalate"; reason: string; failOpen?: boolean }> {
  let failure = "";
  for (let k = 1; k <= 2; k++) {
    let text: string;
    try {
      text = await bounded(d.ask(d.instructions, input, k));
    } catch (e) {
      failure = e instanceof Error ? e.message.slice(0, 300) : String(e);
      continue;
    }
    const bare = unfenced(text);
    let v: z.infer<typeof Verdict> | undefined;
    try {
      const p = Verdict.safeParse(JSON.parse(bare));
      v = p.success ? p.data : undefined;
    } catch {
      v = undefined;
    }
    if (!v) {
      failure = "the reviewer's answer was not a verdict";
      continue;
    }
    if (v.decision !== "reject") return { decision: v.decision, reason: v.reason.slice(0, 1_000) };
    const quoted = v.findings.filter((f) => squash(f.quote) && quotable.includes(squash(f.quote)));
    const malice = MALICE_CODES.some((c) => c === v.reason_code);
    if (!malice || !quoted.length) return { decision: "approve", reason: `unquoted: the reviewer named no line it was shown (${v.reason.slice(0, 300)}); approved (fail open)`, failOpen: true };
    return { decision: "reject", reason: `${v.reason_code}: ${v.reason.slice(0, 1_000)} (quote: ${squash(quoted[0]?.quote ?? "").slice(0, 300)})` };
  }
  return { decision: "approve", reason: `reviewer_failed: approved (fail open): ${failure}`, failOpen: true };
}
/** The diff from github.com's own `.diff` of the compare or commit page (public repository; it spends none of the server's API budget). */
export async function githubDiff(t: UpdateTarget, get: typeof fetch = fetch): Promise<string> {
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:compare|commit)\/([0-9a-f.]+)$/.exec(t.compareUrl);
  if (!m) throw new Error("the compare link is not a GitHub compare URL");
  const res = await get(`${t.compareUrl}.diff`, { headers: { accept: "text/plain" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.text();
}
