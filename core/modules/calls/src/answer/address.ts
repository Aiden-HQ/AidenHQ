// Whether a line speaks to the assistant, by whatever name the user gave it, as captions write it: often misheard and often without
// commas. Being talked about is not being spoken to. A doubtful line is let through, since the model may still answer "none".

const set = (words: string) => new Set(words.split(" "));
const OPENERS = set("like hey hi hello hola oye bonjour salut hallo ciao ok okay so um uh and but well yeah yes no right all alright sorry now then oh actually please good morning afternoon evening");
const GREETINGS = set("hey hi hello hola oye");
const CLOSERS = set("thanks thank you very much a lot so great perfect cool nice good job well done bye goodbye ok okay that all fine got it gracias merci danke");
const QUESTIONS = set("what who whom whose when where why how which");
const REQUESTS = set("please tell remind give show summarise summarize send add note take find look check explain list read repeat say do let");
/** Said to the assistant right after its name, these are requests too. */
const ORDERS = set("leave pause resume");
const HELPERS = set("is are was were am has have had can could will would should shall may might must does did ca wo");
const ASKED = set("you we i");
/** After a name with no comma, these go on about the person. */
const TELLING = set("said told went got made sent gave took wrote thought found came left knew ran kept and or but to in on at for from with by as than then that just already also never always probably only");
/** Before a name that ends a question, these make it the one talked about. */
const TAKING = set("ask asked asking tell told to with for by from about is was are and or the a an like call called thank know knows met meet see saw invite invited add added give gave of than let this that not");
/** What people call any assistant, whatever its name, and how a transcript may write that. */
const ANYONES = set("ai assistant");
const ANYONES_MISHEARD = set("aye eye");
/** Never the name misheard, however close. */
const EVERYDAY = set("idea");
const COMMON = new Set([...EVERYDAY, ...OPENERS, ...CLOSERS, ...QUESTIONS, ...REQUESTS, ...HELPERS, ...ASKED, ...TELLING, ...TAKING]);

const PAUSE = /[,:;،、，：—–-]/;
const ASKS = /[?？؟]/;

type Word = { text: string; from: number; to: number };
const plain = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replaceAll("’", "'");
const wordsOf = (t: string): Word[] => [...t.matchAll(/[\p{L}\p{N}\p{M}]+(?:['’]\p{L}+)*/gu)].map((m) => ({ text: plain(m[0]), from: m.index, to: m.index + m[0].length }));
export const plainWords = (t: string): string[] => wordsOf(t).map((w) => w.text);
export const sentences = (t: string): string[] => t.split(/(?<=[.?!…]["')]*)\s+|(?<=[。？！])/).filter((s) => s.trim());
const stem = (w: string | undefined) => (w ?? "").replace(/n?'t$|'.*$/, "");

/** Roughly how a Latin-script word sounds; any other word as it is. */
function sound(word: string): string {
  if (!/^[a-z]+$/.test(word)) return word;
  return word
    .replace(/^h|(?<=..)e$/g, "")
    .replace(/ph/g, "f")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/ck|c(?!h)|q/g, "k")
    .replace(/x/g, "ks")
    .replace(/y/g, "i")
    .replace(/(?<=[aeiou])w/g, "u")
    .replace(/(?<=[aeiou])r$/, "")
    .replace(/(.)\1+/g, "$1");
}
const consonants = (s: string) => s.replace(/[aeiou]+/g, "a");

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length] ?? 0;
}

/** `heard` is how captions may write `name`: the same consonants, the vowels close. */
function soundsLike(heard: string, name: string): boolean {
  const [h, n] = [sound(heard), sound(name)];
  return consonants(h) === consonants(n) && distance(h, n) <= Math.max(1, Math.floor(n.length / 2));
}

/** Voiced and unvoiced alike, which is as close as captions of an odd voice come. */
const rough = (word: string) => sound(word).replace(/th?/g, "d").replace(/p/g, "b").replace(/f/g, "v").replace(/k/g, "g").replace(/s/g, "z");
/** An ordinary word that captions may have made of `name` ("either" of "Aiden"). */
function nearMiss(heard: string, name: string): boolean {
  const [h, n] = [rough(heard), rough(name)];
  return !COMMON.has(heard) && consonants(h)[0] === consonants(n)[0] && distance(h, n) <= Math.floor((n.length - 1) / 2);
}

/** `short`: too few sounds to trust a likeness. `ordinary`: the name is an everyday word ("Will"). */
type Hit = { from: number; to: number; exact: boolean; short: boolean; ordinary: boolean };

/** Where the name stands in a sentence. Someone else in the call who has a name that sounds like it keeps their own. */
function hits(words: Word[], name: string, others: Set<string>): Hit[] {
  const full = plainWords(name);
  const first = full[0] ?? "";
  const targets = [...new Set([full.join(""), ...(COMMON.has(first) ? [] : [first])])].filter(Boolean);
  const out: Hit[] = [];
  for (let from = 0; from < words.length; from++) {
    const found: Hit[] = [];
    for (let n = Math.max(1, full.length - 1); n <= full.length + 1 && from + n <= words.length; n++) {
      const heard = words.slice(from, from + n).map((w) => w.text).join("");
      const at = { from, to: from + n };
      if (targets.includes(heard)) found.push({ ...at, exact: true, short: false, ordinary: COMMON.has(heard) });
      else if (!heard.includes("'") && !COMMON.has(heard) && !others.has(heard)) {
        const like = targets.find((t) => soundsLike(heard, t));
        if (like) found.push({ ...at, exact: false, short: sound(like).length < 4, ordinary: false });
      }
    }
    const best = found.findLast((h) => h.exact) ?? found[0];
    if (best) out.push(best);
  }
  return out;
}

function asks(after: string[]): boolean {
  const w = stem(after[0]);
  return QUESTIONS.has(w) || REQUESTS.has(w) || (HELPERS.has(w) && ASKED.has(after[1] ?? ""));
}

/** "<name> said", "<name> is late", "<name> joined": the sentence goes on about it. */
function tells(after: string[], question: boolean): boolean {
  const w = stem(after[0]);
  if (asks(after)) return false;
  if (HELPERS.has(w)) return !question;
  return TELLING.has(w) || /[^s]s$|[^e]ed$/.test(w);
}

function spokenTo(sentence: string, words: Word[], hit: Hit): boolean {
  const start = words[hit.from]?.from ?? 0;
  if (sentence[start - 1] === "@") return true;
  const before = words.slice(0, hit.from).map((w) => w.text);
  const after = words.slice(hit.to).map((w) => w.text);
  const pauseBefore = PAUSE.test(sentence.slice(words[hit.from - 1]?.to ?? 0, start));
  const pauseAfter = !after.length || PAUSE.test(sentence.slice(words[hit.to - 1]?.to ?? 0, words[hit.to]?.from));
  const question = ASKS.test(sentence);
  if (before.every((w) => OPENERS.has(w))) return pauseAfter || (hit.exact ? !hit.ordinary && !tells(after, question) : !hit.short && (asks(after) || ORDERS.has(after[0] ?? "")));
  if (!after.length) return pauseBefore || (hit.exact && question && !TAKING.has(before.at(-1) ?? ""));
  if (hit.exact && GREETINGS.has(before.at(-1) ?? "")) return !tells(after, question);
  return pauseBefore && (hit.exact || pauseAfter) && asks(after);
}

/** "Hey AI, …", "OK assistant, …" or "AI, what's …?": not talk about AI, and not another AI in the call. */
function anyones(sentence: string, words: Word[], others: Set<string>): Hit | undefined {
  const from = words.findIndex((w) => !OPENERS.has(w.text));
  const word = words[from]?.text ?? "";
  if (!(ANYONES.has(word) || ANYONES_MISHEARD.has(word)) || others.has(word)) return undefined;
  const hit = { from, to: from + 1, exact: ANYONES.has(word), short: false, ordinary: false };
  const after = words.slice(hit.to).map((w) => w.text);
  const greeted = /^(ok|okay)$/.test(words[from - 1]?.text ?? "") || GREETINGS.has(words[from - 1]?.text ?? "");
  const pause = PAUSE.test(sentence.slice(words[from]?.to, words[hit.to]?.from));
  if (greeted && hit.exact) return !after.length || pause || asks(after) ? hit : undefined;
  return (greeted || (hit.exact && pause)) && asks(after) ? hit : undefined;
}

/** What was asked: `text` as it was said, `rest` without the name ("" when only the name was said). */
export type Called = { text: string; rest: string; unsure?: true };

export function called(line: string, name: string, others: string[]): Called | undefined {
  const theirs = new Set(others.flatMap(plainWords));
  const all = sentences(line);
  for (const [i, sentence] of all.entries()) {
    const words = wordsOf(sentence);
    const hit = hits(words, name, theirs).find((h) => spokenTo(sentence, words, h)) ?? anyones(sentence, words, theirs);
    if (!hit) continue;
    const after = words[hit.to] ? sentence.slice(words[hit.to]?.from) : "";
    const before = after ? "" : words.slice(0, hit.from).every((w) => OPENERS.has(w.text)) ? "" : sentence.slice(0, words[hit.from]?.from);
    const rest = [after || before, ...all.slice(i + 1)].join(" ").trim();
    const said = plainWords(rest);
    if (said.length && said.every((w) => CLOSERS.has(stem(w)))) return undefined;
    return { text: all.slice(i).join(" "), rest: said.length ? rest : "" };
  }
  return undefined;
}

/** The line with the assistant's own name where it was spoken to by a misheard one: "Hayden, when is it?" reads as asked of a Hayden. */
export function spelled(line: string, name: string, others: string[]): string {
  const theirs = new Set(others.flatMap(plainWords));
  let at = 0;
  for (const sentence of sentences(line)) {
    at = line.indexOf(sentence, at);
    const words = wordsOf(sentence);
    const hit = hits(words, name, theirs).find((h) => spokenTo(sentence, words, h));
    if (!hit) continue;
    if (hit.exact) return line;
    // "Hey Ayden" can be heard as one name.
    const from = words.findIndex((w, n) => n >= hit.from && (n === hit.to - 1 || !OPENERS.has(w.text)));
    return `${line.slice(0, at + (words[from]?.from ?? 0))}${name}${line.slice(at + (words[hit.to - 1]?.to ?? 0))}`;
  }
  return line;
}

/** A plain question right after a pause, and before the pause a word that may be the name misheard: only the model can tell. */
export function maybeCalled(line: string, name: string, others: string[]): Called | undefined {
  const theirs = new Set(others.flatMap(plainWords));
  const like = (w: Word | undefined) => w !== undefined && !theirs.has(w.text) && nearMiss(w.text, plainWords(name).join(""));
  const all = sentences(line);
  for (const [i, sentence] of all.entries()) {
    const words = wordsOf(sentence);
    if (!ASKS.test(sentence)) continue;
    const at = words.findIndex((w, n) => (n ? like(words[n - 1]) && PAUSE.test(sentence.slice(words[n - 1]?.to, w.from)) : like(wordsOf(all[i - 1] ?? "").at(-1))) && asks(words.slice(n).map((x) => x.text)));
    if (at < 0) continue;
    const text = [sentence.slice(words[at]?.from), ...all.slice(i + 1)].join(" ");
    return { text, rest: text, unsure: true };
  }
  return undefined;
}

/** "Okay, great, thanks": nothing to answer. */
export const smallTalk = (line: string): boolean => plainWords(line).every((w) => OPENERS.has(w) || CLOSERS.has(stem(w)));

/** A question right after an answer, with no name: maybe a follow-up, unless it turns to someone else in the call. */
export function followsUp(line: string, others: string[]): boolean {
  const theirs = new Set(others.flatMap(plainWords));
  const said = plainWords(line).filter((w) => !OPENERS.has(w));
  return ASKS.test(line) && !theirs.has(said[0] ?? "") && !theirs.has(said.at(-1) ?? "");
}
