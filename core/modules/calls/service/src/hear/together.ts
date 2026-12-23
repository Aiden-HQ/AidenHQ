// What was said, from two sources: the words written down here and the call's own captions, which know who is speaking, come later and
// miss more. Each thing said becomes one line, and what only one of them caught is kept.
import { called } from "../../../src/answer/address.ts";
import type { Read } from "../meet/tab.ts";
import type { Speech } from "./index.ts";

type Line = Read["lines"][number];
type Person = Line["person"];
type Row = { line: string; person: Person; text: string; first: number; last: number; final: boolean; /** How many of its words went with an earlier stretch. */ used: number };
type Said = Speech & { line: string; person: Person; sent: string; row?: { of: Row; from: number } };

/** A caption shows this long after the words were said, at most. */
const LAG_MS = 2_000;
/** Words nobody's caption has shown yet wait this long for one, from when they were said. */
const WHO_MS = 2_200;
/** A finished caption waits this long for our own words of the same thing. */
const HOLD_MS = 4_000;
/** The part of a caption's words we must have heard ourselves for it to say nothing new. */
const SAME = 0.7;
/** Words are a person's for certain, and carry their id, when most of what their caption shows is in them and it is more than a word or two. */
const SURE = { share: 0.5, words: 3 };
const KEPT_MS = 60_000;
/** Whoever no caption shows. */
const NOBODY = "Someone";
/** By Meet's id where both have one: a caption may come with the name alone. */
const same = (a: Person, b: Person) => (a.ref && b.ref ? a.ref === b.ref : a.name === b.name);

const wordsOf = (s: string) => s.toLowerCase().replace(/['’]/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** What a caption shows beyond its first `n` words. */
const beyond = (text: string, n: number) => text.trim().split(/\s+/).slice(n).join(" ");
/** How much of `a` is in `b`. */
function share(a: string[], b: string[]): number {
  const has = new Set(b);
  return a.length ? a.filter((w) => has.has(w)).length / a.length : 0;
}

type Ports = {
  /** What the assistant is called. */
  name: string;
  /** Everyone else in the call, as far as is known. */
  people(): Person[];
  /** Since when that is one person and no more. */
  pair(): number | undefined;
  hearing: { up(): boolean; busy(): boolean };
  tell(l: Line): void;
  /** A line told before, which goes on in another. */
  drop(line: string): void;
  now(): number;
};

export function together({ name, people, pair, hearing, tell, drop, now }: Ports) {
  let rows: Row[] = [];
  let said: Said[] = [];
  let unknown: Speech[] = [];
  /** Captions told as they are, our own words of them not having come. */
  let told: Row[] = [];
  let count = 0;
  // A call it comes back to has lines already.
  const own = `own-${crypto.randomUUID().slice(0, 8)}`;

  const others = (p: Person) => people().filter((o) => !same(o, p)).map((o) => o.name);

  /** Our words, with the assistant's name where only the caption caught it. */
  function best(text: string, caption: string, person: Person): string {
    const names = others(person);
    const theirs = called(caption, name, names);
    if (called(text, name, names) || !theirs) return text;
    // Our first word is the name misheard when the caption goes on after the name with our second.
    const [first, second] = wordsOf(text);
    const misheard = second !== undefined && first !== second && second === wordsOf(theirs.rest)[0];
    return `${name}, ${misheard ? text.replace(/^\P{L}*[\p{L}\p{N}'’]+[^\p{L}\p{N}]*/u, "") : text}`;
  }

  /** The caption that shows it, by when it changed and then by its words. `sure`: no other could still turn up. */
  function speaker(s: Speech): { row?: Row; person?: Person; sure: boolean } {
    const mine = wordsOf(s.text);
    const near = rows.filter((r) => r.last >= s.from && r.first <= s.to + LAG_MS).map((row) => ({ row, share: share(wordsOf(beyond(row.text, row.used)), mine) }));
    const top = near.sort((a, b) => b.share - a.share || b.row.last - a.row.last)[0];
    // Somebody who left since may have said it.
    const [only] = (pair() ?? Infinity) <= s.from ? people() : [];
    if (only) return { ...(top ? { row: top.row } : {}), person: only, sure: true };
    if (top && top.share > 0) {
      const shown = wordsOf(beyond(top.row.text, top.row.used));
      const certain = top.share >= SURE.share && (share(mine, shown) >= SURE.share || top.share * shown.length >= SURE.words);
      return { row: top.row, person: certain ? top.row.person : { name: top.row.person.name }, sure: true };
    }
    // A caption with other words is somebody else talking at the time: a yes must never pass for another person's.
    return { sure: false };
  }

  function tellAs(r: Row): void {
    told.push(r);
    tell({ line: r.line, person: r.person, text: r.text, final: true });
  }
  /** Our words came after all, once their captions were told: they only correct a caption that has fewer of them. */
  function late(s: Speech): boolean {
    const mine = wordsOf(s.text);
    const shown = told.filter((r) => r.last >= s.from && r.first <= s.to + LAG_MS);
    if (share(mine, shown.flatMap((r) => wordsOf(r.text))) < SAME) return false;
    const less = shown.find((r) => wordsOf(r.text).length < mine.length && share(wordsOf(r.text), mine) >= SAME && share(mine, wordsOf(r.text)) >= SAME);
    if (less) {
      less.text = best(s.text, less.text, less.person);
      tell({ line: less.line, person: less.person, text: less.text, final: true });
    }
    return true;
  }

  function place(s: Speech): boolean {
    if (late(s)) return true;
    const { row, person, sure } = speaker(s);
    if (!sure && now() < s.to + WHO_MS) return false;
    // Nobody knows whether two of these are one person, so each is its own.
    const who = person ?? { ref: `unshown-${++count}`, name: NOBODY };
    const from = row?.used ?? 0;
    const caption = row ? beyond(row.text, from) : "";
    const sent = best(s.text, caption, who);
    const mine: Said = { ...s, line: `${own}-${++count}`, person: who, sent, ...(row ? { row: { of: row, from } } : {}) };
    said.push(mine);
    // Before its caption is let go, which may let a chat message pass that was typed after these words.
    tell({ line: mine.line, person: who, text: sent, final: true });
    if (row) {
      row.used = row.text.trim().split(/\s+/).length;
      drop(row.line);
    }
    return true;
  }

  /** Whether we heard it ourselves, from the same person as far as we know. */
  const covered = (r: Row) => {
    const mine = said.filter((s) => (s.person.name === NOBODY || same(s.person, r.person)) && s.to >= r.first - LAG_MS && s.from <= r.last);
    return share(wordsOf(r.text), mine.flatMap((s) => wordsOf(s.sent))) >= SAME;
  };

  function settle(r: Row): boolean {
    if (covered(r)) {
      // The caption may have caught the name only after our words went out.
      const last = said.findLast((s) => s.row?.of === r);
      const sent = last && best(last.text, beyond(r.text, last.row?.from ?? 0), last.person);
      if (last && sent && sent !== last.sent) {
        last.sent = sent;
        tell({ line: last.line, person: last.person, text: sent, final: true });
      }
      drop(r.line);
      return true;
    }
    if (hearing.up() && (hearing.busy() || unknown.length) && now() - r.last < HOLD_MS) return false;
    tellAs(r);
    return true;
  }

  function pass(): void {
    unknown = unknown.filter((s) => !place(s));
    rows = rows.filter((r) => (r.final ? !settle(r) : now() - r.last < KEPT_MS));
    said = said.filter((s) => now() - s.to < KEPT_MS);
    told = told.filter((r) => now() - r.last < KEPT_MS);
  }

  return {
    words(s: Speech): void {
      unknown.push(s);
      pass();
    },
    /** The captions that changed since the last look, if any. */
    captions(lines: Line[]): void {
      for (const l of lines) {
        let r = rows.find((x) => x.line === l.line);
        if (!r) rows.push((r = { line: l.line, person: l.person, text: "", first: now(), last: now(), final: false, used: 0 }));
        if (r.text !== l.text) r.last = now();
        Object.assign(r, { person: l.person, text: l.text, final: l.final });
        if (!l.final && !covered(r)) tell(l);
      }
      pass();
    },
    /** The call is over, or nothing is heard here any more: what still waits is told as it is. */
    end(): void {
      for (const r of rows.filter((x) => x.final)) if (!covered(r)) tellAs(r);
      rows = rows.filter((x) => !x.final);
    },
  };
}
