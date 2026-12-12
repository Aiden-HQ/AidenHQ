import { isMap, isPair, isScalar, isSeq, parseDocument, type Node, type Pair } from "yaml";

// Text edits on a manifest that keep everything they don't touch (comments, flow padding, quoting): each edit splices the
// source at the parsed node's offsets, so a codemod's diff is only what it changed.

export type Path = (string | number)[];

/** One rewrite of a manifest's source to module API 3: idempotent, and a no-op on a manifest already in the new form. */
export type Transform = { id: string; does: string; run: (src: string) => string };

export function parse(src: string) {
  const doc = parseDocument(src);
  if (doc.errors.length) throw new Error(doc.errors.map((e) => e.message).join("; "));
  return doc;
}

const lineStart = (src: string, i: number) => src.lastIndexOf("\n", i - 1) + 1;
const lineEnd = (src: string, i: number) => {
  const n = src.indexOf("\n", i);
  return n < 0 ? src.length : n + 1;
};
const splice = (src: string, from: number, to: number, text: string) => src.slice(0, from) + text + src.slice(to);
const rangeOf = (n: Node) => {
  if (!n.range) throw new Error("a node with no source range");
  return n.range;
};

/** The node at `path` (map keys and sequence indexes), or undefined. */
export function nodeAt(src: string, path: Path): Node | undefined {
  const n = path.length ? parse(src).getIn(path, true) : parse(src).contents;
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  return n && typeof n === "object" && "range" in (n as object) ? (n as Node) : undefined;
}

/** The plain value at `path`. */
export function valueAt(src: string, path: Path): unknown {
  return dig(parse(src).toJS(), path);
}
// as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
const dig = (v: unknown, path: Path): unknown => path.reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string | number, unknown>)[k] : undefined), v);

function pairOf(src: string, path: Path): { pair: Pair<Node, Node | null>; flow: boolean; parent: Node } | undefined {
  const parent = nodeAt(src, path.slice(0, -1));
  if (!isMap(parent)) return undefined;
  const key = path.at(-1);
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  const pair = parent.items.find((p) => isScalar(p.key) && p.key.value === key) as Pair<Node, Node | null> | undefined;
  return pair ? { pair, flow: Boolean(parent.flow), parent } : undefined;
}

// A flow collection rewritten from its items' own source text, with the padding it had (`[ a ]` or `[a]`).
function rewriteFlow(src: string, node: Node, parts: string[]): string {
  const [from, to] = rangeOf(node);
  const open = src[from] ?? "[";
  const close = open === "{" ? "}" : "]";
  const pad = src[from + 1] === " " && parts.length ? " " : "";
  return splice(src, from, to, `${open}${pad}${parts.join(", ")}${pad}${close}`);
}
const flowItems = (src: string, node: Node): string[] => {
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  const items = (isMap(node) || isSeq(node) ? node.items : []) as (Node | Pair<Node, Node | null>)[];
  return items.map((it) => {
    if (isPair(it)) {
      // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
      const k = it.key as Node;
      // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
      const end = it.value ? rangeOf(it.value as Node)[1] : rangeOf(k)[1];
      return src.slice(rangeOf(k)[0], end);
    }
    // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
    const r = rangeOf(it as Node);
    return src.slice(r[0], r[1]);
  });
};

// The lines a block entry spans: from its first line (with the comment lines right above it) to the end of its value.
function blockLines(src: string, start: number, end: number): [number, number] {
  let from = lineStart(src, start);
  for (;;) {
    const prev = lineStart(src, from - 1);
    if (from === 0 || !/^\s*#/.test(src.slice(prev, from))) break;
    from = prev;
  }
  return [from, lineEnd(src, Math.max(start, end - 1))];
}

/** Removes the key at `path` with its value; nothing when it is absent. */
export function removeKey(src: string, path: Path): string {
  const at = pairOf(src, path);
  if (!at) return src;
  const { pair, flow, parent } = at;
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  if (flow) return rewriteFlow(src, parent, flowItems(src, parent).filter((_, i) => (parent as unknown as { items: unknown[] }).items[i] !== pair));
  const end = pair.value ? rangeOf(pair.value)[1] : rangeOf(pair.key)[1];
  const [from, to] = blockLines(src, rangeOf(pair.key)[0], end);
  return splice(src, from, to, "");
}

/** Removes the items of the sequence at `path` that `drop` picks. */
export function removeItems(src: string, path: Path, drop: (value: unknown) => boolean): string {
  const seq = nodeAt(src, path);
  if (!isSeq(seq)) return src;
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  const items = seq.items as Node[];
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  const keep = items.map((it) => !drop(isScalar(it) ? it.value : (it as unknown as { toJSON(): unknown }).toJSON()));
  if (keep.every(Boolean)) return src;
  if (seq.flow) return rewriteFlow(src, seq, flowItems(src, seq).filter((_, i) => keep[i]));
  // A block list emptied whole would leave a bare key (null): it becomes `[]`.
  if (!keep.some(Boolean)) {
    const [from, to] = rangeOf(seq);
    return splice(src, src.lastIndexOf(":", from) + 1, to, " []\n");
  }
  let out = src;
  for (let i = items.length - 1; i >= 0; i--) {
    if (keep[i]) continue;
    // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
    const [s, e] = rangeOf(items[i] as Node);
    const [from, to] = blockLines(out, s, e);
    out = splice(out, from, to, "");
  }
  return out;
}

/** Replaces the source text of the node at `path`. */
export function replaceNode(src: string, path: Path, text: string): string {
  const n = nodeAt(src, path);
  if (!n) throw new Error(`no node at ${path.join(".")}`);
  const [from, to] = rangeOf(n);
  return splice(src, from, to, text);
}

/** The source text of a block entry's value, re-indented by `by` spaces (negative to dedent). */
export function indentBlock(text: string, by: number): string {
  return text
    .split("\n")
    .map((l) => (l.trim() === "" ? l : by >= 0 ? " ".repeat(by) + l : l.slice(Math.min(-by, l.length - l.trimStart().length))))
    .join("\n");
}

/** The whole lines a block key spans (comments above it included), as written. */
export function keyLines(src: string, path: Path): string | undefined {
  const at = pairOf(src, path);
  if (!at || at.flow) return undefined;
  const end = at.pair.value ? rangeOf(at.pair.value)[1] : rangeOf(at.pair.key)[1];
  const [from, to] = blockLines(src, rangeOf(at.pair.key)[0], end);
  return src.slice(from, to);
}

/** Inserts whole lines right after the block entry at `path`, or at the end of the document when the path is []. */
export function insertAfter(src: string, path: Path, lines: string): string {
  const text = lines.endsWith("\n") ? lines : `${lines}\n`;
  if (!path.length) return src.endsWith("\n") || !src.length ? src + text : `${src}\n${text}`;
  const at = pairOf(src, path);
  if (!at || at.flow) throw new Error(`no block key at ${path.join(".")}`);
  const end = at.pair.value ? rangeOf(at.pair.value)[1] : rangeOf(at.pair.key)[1];
  const to = lineEnd(src, Math.max(rangeOf(at.pair.key)[0], end - 1));
  // A last line with no newline of its own gets one before the inserted lines.
  return splice(src, to, to, to === src.length && !src.endsWith("\n") ? `\n${text}` : text);
}

/** The column a block key at `path` starts at. */
export function columnOf(src: string, path: Path): number {
  const at = pairOf(src, path);
  if (!at) throw new Error(`no key at ${path.join(".")}`);
  const s = rangeOf(at.pair.key)[0];
  return s - lineStart(src, s);
}

/** Adds `line` (`key: value`) as the first entry of the map at `path`, above the first entry's own comments. */
export function prependKey(src: string, path: Path, line: string): string {
  const map = nodeAt(src, path);
  if (!isMap(map)) throw new Error(`no map at ${path.join(".")}`);
  if (map.flow || !map.items.length) return rewriteFlow(src, map, [line, ...flowItems(src, map)]);
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  const s = rangeOf(map.items[0]?.key as Node)[0];
  const [from] = blockLines(src, s, s);
  return splice(src, from, from, `${" ".repeat(s - lineStart(src, s))}${line}\n`);
}

/** Replaces the key at `path` with `line` (`key: value`) and lifts its map value's entries into the parent map, in its place. */
export function liftKey(src: string, path: Path, line: string): string {
  const at = pairOf(src, path);
  if (!at) throw new Error(`no key at ${path.join(".")}`);
  const { pair, flow, parent } = at;
  const value = pair.value;
  if (!isMap(value)) throw new Error(`${path.join(".")} is not a map`);
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  if (flow) return rewriteFlow(src, parent, flowItems(src, parent).flatMap((part, i) => ((parent as unknown as { items: unknown[] }).items[i] === pair ? [line, ...flowItems(src, value)] : [part])));
  const [ks, ke] = rangeOf(pair.key);
  const colon = src.indexOf(":", ke);
  const keyLineEnd = lineEnd(src, ks);
  const col = ks - lineStart(src, ks);
  const head = src.slice(0, ks) + line + src.slice(colon + 1, keyLineEnd);
  if (value.flow) {
    const after = src.slice(rangeOf(value)[1], lineEnd(src, rangeOf(value)[1]));
    const entries = flowItems(src, value).map((e) => `${" ".repeat(col)}${e}\n`).join("");
    return `${src.slice(0, ks)}${line}${after.trimEnd() ? ` ${after.trim()}` : ""}\n${entries}${src.slice(lineEnd(src, rangeOf(value)[1]))}`;
  }
  // as: the yaml library types parsed nodes loosely; the source just parsed holds this node kind
  const first = rangeOf(value.items[0]?.key as Node)[0];
  const end = lineEnd(src, Math.max(first, rangeOf(value)[1] - 1));
  return head + indentBlock(src.slice(keyLineEnd, end), col - (first - lineStart(src, first))) + src.slice(end);
}

/** The source text of the node at `path`, as written. */
export function textOf(src: string, path: Path): string {
  const n = nodeAt(src, path);
  if (!n) throw new Error(`no node at ${path.join(".")}`);
  const [from, to] = rangeOf(n);
  return src.slice(from, to);
}

/** The source offsets of the whole lines a block key spans, comments above it included (what `keyLines` returns). */
export function entrySpan(src: string, path: Path): [number, number] {
  const at = pairOf(src, path);
  if (!at || at.flow) throw new Error(`no block key at ${path.join(".")}`);
  const end = at.pair.value ? rangeOf(at.pair.value)[1] : rangeOf(at.pair.key)[1];
  return blockLines(src, rangeOf(at.pair.key)[0], end);
}

/** Replaces the whole lines of the block key at `path` (not the comments above it) with `lines`. */
export function replaceEntry(src: string, path: Path, lines: string): string {
  const at = pairOf(src, path);
  if (!at || at.flow) throw new Error(`no block key at ${path.join(".")}`);
  const end = at.pair.value ? rangeOf(at.pair.value)[1] : rangeOf(at.pair.key)[1];
  const s = rangeOf(at.pair.key)[0];
  return splice(src, lineStart(src, s), lineEnd(src, Math.max(s, end - 1)), lines.endsWith("\n") ? lines : `${lines}\n`);
}
