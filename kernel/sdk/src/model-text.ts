// Model-format text a completion can leak into a reply as literal text, and the policy that removes it at the edges: the
// tokenizer/chat-template sentinels and headers (`stripSentinels`, which a job's stored last message already goes through in
// jobs.ts), and the tool-call markup a model writes as text instead of calling a tool. The markup has one definition here
// (`hasToolMarkup`), so the task tools' refusal and the kernel's reply sanitizer cannot drift apart; scripts/sync-shared.ts
// copies this file into the task tools' server.

/**
 * Model-format sentinels a tokenizer or chat template can leak into a reply as literal text: DeepSeek's begin/end of sentence
 * (its word separator is U+2581, and a model may echo it with underscores instead), the `<|...|>` chat templates, Gemma's
 * `<start_of_turn>` and OpenAI's `<|endoftext|>`. A run whose whole answer was sentinels is left with no message at all, which
 * its dispatcher reads as one that ended without a reply.
 */
const SENTINELS = [
  "<\uff5cbegin\u2581of\u2581sentence\uff5c>", "<\uff5cend\u2581of\u2581sentence\uff5c>",
  "<\uff5cbegin_of_sentence\uff5c>", "<\uff5cend_of_sentence\uff5c>",
  "<begin\u2581of\u2581sentence>", "<end\u2581of\u2581sentence>", "<begin_of_sentence>", "<end_of_sentence>",
  "<|im_start|>", "<|im_end|>", "<\uff5cim_start\uff5c>", "<\uff5cim_end\uff5c>",
  "<|start_header_id|>", "<|end_header_id|>", "<|eot_id|>", "<|eom_id|>",
  "<start_of_turn>", "<|end_of_turn|>", "<end_of_turn>",
  "<|begin_of_text|>", "<|end_of_text|>", "<|endoftext|>",
  "<\uff5cend\u2581of\u2581text\uff5c>", "<|end\u2581of\u2581text|>",
  // DeepSeek's turn markers, which stand alone at an edge and name the role in the marker itself.
  "<\uff5cUser\uff5c>", "<\uff5cAssistant\uff5c>", "<\uff5cSystem\uff5c>",
];
/**
 * A chat template's message header and the roles its own template gives a turn: `model` is Gemma's role, not ChatML's, so a
 * reply that opens with `<|im_start|>model` is a heading, and its text stays.
 */
const HEADERS: { text: string; roles: string[] }[] = [
  { text: "<|im_start|>", roles: ["system", "user", "assistant", "tool", "ipython"] },
  { text: "<\uff5cim_start\uff5c>", roles: ["system", "user", "assistant", "tool", "ipython"] },
  { text: "<|start_header_id|>", roles: ["system", "user", "assistant", "ipython", "tool"] },
  { text: "<start_of_turn>", roles: ["user", "model", "system"] },
];
/** The padding beside a sentinel: whitespace and the invisible characters a tokenizer leaves around one. */
const PAD = /[\s\u200b\ufeff\u2060]/;
/** The first index at or after `from` that is not padding, and the last before `to` that is not. */
const skipStart = (text: string, from: number, to: number) => {
  let i = from;
  while (i < to && PAD.test(text[i]!)) i++;
  return i;
};
const skipEnd = (text: string, from: number, to: number) => {
  let i = to;
  while (i > from && PAD.test(text[i - 1]!)) i--;
  return i;
};
/** The same as `skipEnd` inside a line: spaces and invisible characters, never a newline. */
const skipSpace = (text: string, from: number, to: number) => {
  let i = to;
  while (i > from && /[ \t\u200b\ufeff\u2060]/.test(text[i - 1]!)) i--;
  return i;
};
/** How long a role at `at` is, when one of `roles` starts there and a template delimiter follows it, else 0. */
const roleAt = (text: string, at: number, to: number, roles: string[]) => {
  const role = roles.find((r) => text.startsWith(r, at));
  if (!role) return 0;
  let i = at + role.length;
  while (i < to && /[ \t\u200b\ufeff\u2060]/.test(text[i]!)) i++;
  if (i >= to || text[i] === "\n" || text[i] === "\r") return role.length;
  return HEADERS.some((h) => text.startsWith(h.text, i)) || SENTINELS.some((s) => text.startsWith(s, i)) ? role.length : 0;
};
/** How far a leading header and its role reach past `from`, or undefined when the text there opens with neither. */
const afterHeader = (text: string, from: number, to: number) => {
  const header = HEADERS.find((h) => text.startsWith(h.text, from) && text[from - 1] !== "\\");
  if (!header) return undefined;
  // Only padding, never a newline, may sit between a header and its role: a role on the next line is the reply's own word.
  let at = from + header.text.length;
  while (at < to && /[ \t\u200b\ufeff\u2060]/.test(text[at]!)) at++;
  return at - from + roleAt(text, at, to, header.roles);
};
/** Where the reply's own text ends before a trailing header and its role ("Done.<|im_end|><|im_start|>user"), or undefined. */
const beforeHeader = (text: string, from: number, to: number) => {
  const end = skipEnd(text, from, to);
  for (const header of HEADERS) {
    const role = header.roles.find((r) => end - r.length >= from && text.startsWith(r, end - r.length));
    if (!role) continue;
    // As at the opening edge, a role on the next line is the reply's own word, never a template's role line.
    const head = skipSpace(text, from, end - role.length);
    const at = head - header.text.length;
    if (at >= from && text.startsWith(header.text, at) && text[at - 1] !== "\\") return at;
  }
  return undefined;
};
/**
 * True when the sentinel from `from` to `to` is the whole of a Markdown blockquote line ("> <|im_end|>"): the reply shows the
 * marker on purpose, so it stays. A marker anywhere else is a leak, however it is indented.
 */
const QUOTE_PREFIX = 64;
const quoted = (text: string, from: number, to: number, lineStart: number, limit: number) => {
  // A blockquote's own marks are a handful of characters: a longer prefix is reply text, and is not walked at all.
  if (from - lineStart > QUOTE_PREFIX) return false;
  // A blockquote's own marks, with an optional list marker in front of them ("- > <|im_end|>"): a handful of characters.
  const prefix = text.slice(lineStart, from);
  if (!/^[ \t]*(?:[-*+]|\d+[.)])?[ \t]*>[ \t>]*$/.test(prefix)) return false;
  let i = to;
  while (i < limit && PAD.test(text[i]!)) i++;
  return i === limit;
};
/** The index at which each line starts, so a line start costs a lookup rather than a scan. */
const lineStarts = (text: string) => {
  const starts = [0];
  for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", nl + 1)) starts.push(nl + 1);
  return starts;
};
/** A fenced code block's opening line: a run of at least three backticks or tildes, indented at most three spaces, and an
 * optional info string after it. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** Which lines open inside a fenced code block: the block's own text is the reply's, so a marker there stays. A closing line is
 * a run at least as long as the opening one and nothing but spaces after it, so the three backticks inside a four-backtick
 * block (or a content line like "```js") are its content, not its end. */
const fenceState = (text: string, starts: number[]) => {
  const inside = new Array<boolean>(starts.length);
  let open: { mark: string; length: number } | undefined;
  for (let i = 0; i < starts.length; i++) {
    inside[i] = open !== undefined;
    const end = i + 1 < starts.length ? starts[i + 1]! - 1 : text.length;
    const match = FENCE.exec(text.slice(starts[i]!, end));
    if (!match) continue;
    const [, run, rest] = match;
    if (!open) open = { mark: run![0]!, length: run!.length };
    else if (run![0] === open.mark && run!.length >= open.length && /^[ \t]*$/.test(rest!)) open = undefined;
  }
  return inside;
};

/**
 * A final message without the model-format sentinels a tokenizer or chat template leaks as literal text. They leak at the edges
 * of a completion, so a sentinel at either end is removed, with the padding beside it and the role line its header carries: a
 * reply that was only sentinels is left empty, so its dispatcher reads it as one that ended without a reply, while a reply that
 * shows a marker in a blockquote keeps it. Every step reads only the characters it needs, so a long reply or a run of
 * sentinels costs its own length rather than its square.
 */
export function stripSentinels(text: string): string {
  let from = 0, to = text.length;
  const starts = lineStarts(text);
  let line = 0;
  const leadLine = (at: number) => { while (line + 1 < starts.length && starts[line + 1]! <= at) line++; return starts[line]!; };
  let back = starts.length - 1;
  const tailLine = (at: number) => { while (back > 0 && starts[back]! > at) back--; return starts[back]!; };
  // Each edge is settled once: a removal there shortens the text and never touches the other edge, so neither end is rescanned.
  for (;;) {
    const at = skipStart(text, from, to);
    const after = afterHeader(text, at, to);
    const hit = after !== undefined ? undefined : SENTINELS.find((s) => text.startsWith(s, at) && text[at - 1] !== "\\");
    const reach = after ?? hit?.length;
    // Only what the reply still has before the marker counts as its line's prefix: a sentinel just removed is not there.
    if (reach === undefined || quoted(text, at, at + reach, Math.max(leadLine(at), from), to)) break;
    from = at + reach;
  }
  // The trailing scan stays inside what the leading one left: a reply that is the word `model` after a header is its own text.
  for (;;) {
    const end = skipEnd(text, from, to);
    const head = beforeHeader(text, from, end);
    if (head !== undefined) {
      if (quoted(text, head, end, Math.max(tailLine(head), from), to)) break;
      to = head;
      continue;
    }
    const hit = SENTINELS.find((s) => end - s.length >= from && text.startsWith(s, end - s.length) && text[end - s.length - 1] !== "\\");
    if (!hit || quoted(text, end - hit.length, end, Math.max(tailLine(end - hit.length), from), to)) break;
    to = end - hit.length;
  }
  // The padding a removed sentinel left beside the reply goes with it: the reply is stored as its own text.
  return text.slice(skipStart(text, from, to), skipEnd(text, from, to));
}

/**
 * A complete tool-call element tag, as text: DeepSeek's DSML spelling (fullwidth bars as its separators, e.g. its invoke or
 * parameter element), a bare `<invoke>`, `</parameter>`, `<function_calls>`, or the OpenAI/Nous spelling a model writes when a
 * tool is missing (`<tool_call>`, `<tool_calls>`, `<arg_key>`, `<arg_value>`), all with attributes allowed. One definition, so
 * the task tools' refusal and a reply's sanitizer cannot drift apart.
 */
const TOOL_TAG = /<\/?[\uff5c|]*(?:DSML[^<>]*|tool_calls|tool_call|arg_key|arg_value|invoke|parameter|function_calls)(?:\s[^<>]*|\/)?>/i;
/** Whether `text` carries raw tool-call markup: the task tools refuse such an argument, and a reply's body is stripped of it. */
export const hasToolMarkup = (text: string) => TOOL_TAG.test(text);
/** A complete tool tag at one position (sticky), so a tag at the edge is found from its `<` without scanning the text. */
const TOOL_TAG_AT = new RegExp(TOOL_TAG.source, "iy");
const tagAt = (text: string, at: number) => {
  // A tag is a few hundred characters at most: bound the match so an unterminated one never rescans the reply.
  TOOL_TAG_AT.lastIndex = 0;
  const tag = TOOL_TAG_AT.exec(text.slice(at, at + 300));
  // The element's name alone (DSML's own spelling included), so a block closes only with its own opening tag.
  return tag ? { end: at + tag[0].length, closing: tag[0][1] === "/", selfClosing: tag[0].endsWith("/>"), name: /^<\/?[\uff5c|]*([^\s<>/]*)/.exec(tag[0])![1]!.toLowerCase() } : undefined;
};
/** An opening tag cut off at the end of a completion: DSML's name cut short, or a bare name with unfinished attributes. */
const CUT_TAG = /^<\/?(?:[\uff5c|]+D(?:S(?:M)?)?|[\uff5c|]*DSML(?:[\uff5c|]+[\w:-]*(?:(?:\s+[^\s=<>]+\s*=\s*(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'<>]*))+(?:\s+[\w:-]*)?|\s*))?|(?:tool_calls|tool_call|arg_key|arg_value|invoke|parameter|function_calls)(?:(?:\s+[^\s=<>]+\s*=\s*(?:"[^"\n]*"?|'[^'\n]*'?|[^\s"'<>]*))+(?:\s+[\w:-]*)?|\s*))$/i;
/** A bare name cut short ("<invok"): four characters or more, so a comparison like "x<d" stays prose. */
const CUT_NAME = /^<\/?([a-z_]{4,})$/i;
/** The call element names a completion can cut short, so a dangling `<tool_cal` is markup and `<tool>` is prose. */
const CUT_NAMES = ["invoke", "parameter", "function_calls", "dsml", "tool_call", "tool_calls", "arg_key", "arg_value"];
/** A call element's payload is a few tags and never a blank line, so a block is read at most this far back. */
const BLOCK = 4_000;
/**
 * Where the tool markup that ends exactly at `end` starts, or undefined: a complete tag, a tag cut short at the very end, or,
 * when the tag is a closing one, the whole balanced call element (`<invoke><parameter>London</parameter></invoke>`) with its
 * payload. Prose never counts: only a tag, or a block whose opening tag is a bounded distance back with no blank line inside.
 */
/** Whether the block's opening tag at `p` is inside inline code: between the previous tag (or the line's start) and it, a backtick run is left unclosed (a span closes at the next run of the same length). In doubt the prose stays. */
const inCode = (text: string, starts: number[], p: number) => {
  const before = text.slice(Math.max(starts[lineOf(starts, p)]!, p - 300), p);
  let open: number | undefined;
  for (const [run] of before.slice(before.lastIndexOf(">") + 1).matchAll(/(?<!\\)`+/g)) open = open === undefined ? run.length : open === run.length ? undefined : open;
  return open !== undefined;
};
const toolMarkupEndingAt = (text: string, from: number, end: number, fenced: boolean[], starts: number[]) => {
  const at = text.lastIndexOf("<", end - 1);
  if (at < from) return undefined;
  const tag = tagAt(text, at);
  if (!tag) {
    const cut = end - at <= 300 ? text.slice(at, end) : "";
    if (cut.includes("\n")) return undefined;
    const name = CUT_NAME.exec(cut)?.[1]?.toLowerCase();
    return CUT_TAG.test(cut) || (name && ["invoke", "parameter", "function_calls", "dsml", "tool_call", "tool_calls", "arg_key", "arg_value"].some((n) => n.startsWith(name))) ? at : undefined;
  }
  // A tag never spans a line: an unfinished tag above a prose line is prose.
  if (tag.end !== end || text.slice(at, end).includes("\n")) return undefined;
  if (!tag.closing || fenced[lineOf(starts, at)]) return at;
  const open: string[] = [];
  for (let p = at; p >= Math.max(from, end - BLOCK); p = p > 0 ? text.lastIndexOf("<", p - 1) : -1) {
    const t = tagAt(text, p);
    // Another kind of tag, or a fence, is the reply's own content: the block never reaches across it.
    if (fenced[lineOf(starts, p)]) return at;
    // A literal "<" in the payload ("1 < 2") is not a tag; any other tag is.
    if (!t) { if (!/[\s\d=<]/.test(text[p + 1] ?? " ")) return at; continue; }
    if (t.selfClosing) continue;
    // A call element nests a few tags deep: a longer run of closing tags is a run of tags, stripped one by one.
    if (t.closing) { if (open.push(t.name) > 4) return at; }
    else if (open.pop() !== t.name) return at;
    if (open.length === 0) {
            // Only a block made of plain reply lines: a blank, fenced, quoted or escaped line in it means prose, and the closer alone goes.
      const first = lineOf(starts, p);
      for (let l = first; l <= lineOf(starts, at); l++) {
        // Only the block's own part of each line: a long line is never re-read whole. The first line's quote mark is `keeps`' to check.
        const line = text.slice(Math.max(starts[l]!, p), Math.min(l + 1 < starts.length ? starts[l + 1]! : end, end));
        const quote = l === first ? text.slice(starts[l], starts[l]! + 64) : line;
        if (fenced[l] || !/\S/.test(line) || /^\s*>/.test(quote) || /\\</.test(line)) return at;
      }
      // A block whose opening tag is inside an inline code span is prose about the tag, not a call.
      return inCode(text, starts, p) ? at : p;
    }
  }
  return at;
};
/**
 * A reply body for a lane: the tool-call markup a model can write inside it removed (a call followed by the reply's own prose, a
 * call cut off by the output limit, a call above a notice the sender appended), then `sanitizeReply`'s edge policy (role tags,
 * sentinels). The text `sanitizeReply` keeps as the reply's own (an escaped tag, a tag in a fence or inline code, a whole-line
 * blockquote) is kept here too, and a reply without markup comes back as `sanitizeReply` leaves it. Only whitespace a removed
 * call leaves at the join is tidied, so the reply's own Markdown stays.
 */
export function sanitizeToolText(raw: string): string {
  const starts = lineStarts(raw);
  const fenced = fenceState(raw, starts);
  let out = "", from = 0, removed = false;
  // The inline-code state of the text emitted so far, so a backtick inside a dropped call's payload never opens a span.
  let code: number | undefined;
  const append = (to: number) => {
    const piece = raw.slice(from, to);
    for (let i = 0; i < piece.length;) {
      if (piece[i] === "\n") { code = undefined; i++; continue; }
      if (piece[i] !== "`") { i++; continue; }
      let j = i;
      while (piece[j] === "`") j++;
      code = code === undefined ? j - i : code === j - i ? undefined : code;
      i = j;
    }
    out += piece;
    from = to;
  };
  const drop = (start: number, end: number) => {
    const before = out.replace(/[ \t]+$/, "");
    out = before;
    from = end;
    while (/[ \t]/.test(raw[from] ?? "")) from++;
    // Two surviving words either side of an inline call keep their separation.
    if (/\w/.test(before.at(-1) ?? "") && /\w/.test(raw[from] ?? "")) out += " ";
    // A dropped payload never carries a line's open code span past its own end.
    if (raw.slice(start, end).includes("\n")) code = undefined;
    removed = true;
  };
  for (;;) {
    const at = raw.indexOf("<", from);
    if (at < 0) break;
    const line = lineOf(starts, at);
    // The text before the tag is emitted first, so the code-span state is read at the tag's own `<`.
    append(at);
    const tag = tagAt(raw, at);
    // A fence, an escape, an open code span, or a whole-line blockquote is the reply's own text about the tag.
    if (fenced[line] || raw[at - 1] === "\\" || code !== undefined || quotedLine(raw, starts, line, at)) { append(at + 1); continue; }
    if (!tag) {
      // A call name cut short at a line's end is markup too; a bare `<` in prose is not.
      const stop = raw.indexOf("\n", at);
      const cut = raw.slice(at, stop < 0 ? raw.length : stop);
      const name = CUT_NAME.exec(cut)?.[1]?.toLowerCase();
      if (name && name !== "tool" && (CUT_TAG.test(cut) || CUT_NAMES.some((n) => n.startsWith(name)))) drop(at, at + cut.length);
      else append(at + 1);
      continue;
    }
    // An opening element goes whole with its payload; a lone closing tag goes alone, leaving the prose before it.
    drop(at, tag.closing || tag.selfClosing ? tag.end : elementEnd(raw, at, tag, starts, fenced));
  }
  out += raw.slice(from);
  const clean = sanitizeReply(out);
  // A call that was the whole reply leaves blank space, never an empty line at its edge.
  return removed ? clean.replace(/^[ \t\n]+|[ \t\n]+$/g, "") : clean;
}

/** A line that opens as the reply's own quote ("> <tool_call>", "- > <|im_start|>"): prose about the tag, not a call. */
const quotedLine = (text: string, starts: number[], line: number, at: number) => {
  const start = starts[line]!;
  if (at - start > QUOTE_PREFIX) return false;
  return /^[ \t]*(?:[-*+]|\d+[.)])?[ \t]*>(?:[ \t>]|$)/.test(text.slice(start, at));
};
/** The tags that name a tool after them (`<tool_call>glean`, `<invoke>search`), as against a payload's own tags. */
const CALL_CONTAINER = (name: string) => /(?:^|[\uff5c|])(?:tool_calls?|invoke|function_calls)$/.test(name) || /^[\uff5c|]*dsml/.test(name);
/**
 * Where a call element opened at `tag` ends, payload included: its balanced closer, when the call has one before a blank line
 * that separates whole paragraphs (a payload inside a child element may hold blank lines, as a drafted argument does).
 * Otherwise only the tag goes, with the tool name right after a container tag, so a block never swallows the reply's own prose:
 * an unclosed call ends at its own line, and a tag used in prose ("Wrap it in <parameter> tags.") leaves the words around it.
 */
const elementEnd = (text: string, at: number, tag: { end: number; name: string }, starts: number[], fenced: boolean[]) => {
  const child: string[] = [];
  for (let p = tag.end; p < text.length;) {
    const next = text.indexOf("<", p);
    const newline = text.indexOf("\n", p);
    if (newline >= 0 && (next < 0 || newline < next)) {
      // A blank line at the call's own depth ends its block: a closer below it belongs to the reply's prose.
      if (child.length === 0 && /^[ \t]*\n/.test(text.slice(newline + 1))) break;
      p = newline + 1;
      continue;
    }
    if (next < 0) break;
    const inner = tagAt(text, next);
    // A literal "<" in a payload ("1 < 2") is content, not the start of a tag or of the reply's prose.
    if (!inner) { p = next + 1; continue; }
    if (fenced[lineOf(starts, next)]) break;
    if (inner.selfClosing) { p = inner.end; continue; }
    if (inner.closing) {
      if (inner.name === tag.name && child.length === 0) return inner.end;
      if (child.pop() !== inner.name) break;
    } else child.push(inner.name);
    p = inner.end;
  }
  const stop = text.indexOf("\n", tag.end);
  const rest = text.slice(tag.end, stop < 0 ? text.length : stop);
  const name = CALL_CONTAINER(tag.name) ? /^[ \t]*([^\s<]+)/.exec(rest)?.[1] : undefined;
  return name ? tag.end + rest.indexOf(name) + name.length : tag.end;
};
/**
 * A model-format role tag written bare as text: `<system>`, `<|user|>`, `</assistant>`. Some templates emit it without the
 * sentinel spelling `stripSentinels` knows.
 */
const ROLE = /^<\/?\|?(?:system|user|assistant|model|tool|developer|ipython)\|?(?:\s[^<>]{0,120})?>/i;

/** The line `at` is on, from the line starts. */
const lineOf = (starts: number[], at: number) => {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= at) lo = mid; else hi = mid - 1; }
  return lo;
};
/**
 * A reply's body without model-format markup at its edges: the chat-template headers and sentinels (`stripSentinels`' own
 * policy), a bare opening role tag, and a trailing run of tool-call tags, opening or closing, with a half-written one at the
 * very end. A marker the reply shows on purpose stays: escaped, inside a fenced code block, or the whole of a blockquote line.
 * The fences are read before anything is cut, so a marker that was inside one keeps that fence's protection even once the
 * text after it is gone. A body that was only markup comes back empty, so its dispatcher posts no reply, as at jobs.ts's
 * stored last message. Each edge is walked to its end, so a long reply or a long run of tags costs its own length.
 */
export function sanitizeReply(text: string): string {
  let from = 0, to = text.length;
  const starts = lineStarts(text);
  const fenced = fenceState(text, starts);
  const line = (at: number) => lineOf(starts, at);
  const keeps = (at: number, end: number, limit: number) => text[at - 1] === "\\" || fenced[line(at)] || quoted(text, at, end, Math.max(starts[line(at)]!, from), limit);
  for (;;) {
    const at = skipStart(text, from, to);
    const after = afterHeader(text, at, to);
    const sentinel = after !== undefined ? undefined : SENTINELS.find((s) => text.startsWith(s, at) && text[at - 1] !== "\\");
    const reach = after ?? sentinel?.length;
    if (reach !== undefined) {
      if (keeps(at, at + reach, to)) break;
      from = at + reach;
      continue;
    }
    const role = ROLE.exec(text.slice(at, Math.min(to, at + 160)))?.[0].length ?? 0;
    if (!role || keeps(at, at + role, to)) break;
    from = at + role;
  }
  for (;;) {
    const end = skipEnd(text, from, to);
    const head = beforeHeader(text, from, end);
    if (head !== undefined) {
      if (keeps(head, end, to)) break;
      to = head;
      continue;
    }
    const sentinel = SENTINELS.find((s) => end - s.length >= from && text.startsWith(s, end - s.length) && text[end - s.length - 1] !== "\\");
    // A whole call element at the edge goes with its payload, not just its closing tag; otherwise the tag run is stripped.
    const start = sentinel ? end - sentinel.length : toolMarkupEndingAt(text, from, end, fenced, starts);
    if (start === undefined || keeps(start, end, to)) break;
    to = start;
  }
  return text.slice(skipStart(text, from, to), skipEnd(text, from, to));
}

/** The agent's word for "nothing to send to anyone". */
export const NO_REPLY = "NO_REPLY";
/**
 * A final message read for NO_REPLY: the whole message, or its last line after the run's note. Either way the run is silent
 * (nothing relayed to a person), the sentinel itself is dropped, and the note before it stays as `text` for the task.
 */
export function silentReply(text: string): { text: string; silent: boolean } {
  const t = text.trimEnd();
  if (t.trim() === NO_REPLY) return { text: "", silent: true };
  const at = /\n[ \t]*NO_REPLY$/.exec(t)?.index;
  return at === undefined ? { text, silent: false } : { text: t.slice(0, at).trimEnd(), silent: true };
}
