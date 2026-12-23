import { called, followsUp, sentences } from "./address.ts";
import type { Asked, Reading } from "./model.ts";
import { idOf, presence, stayed, type Person, type Presence, type Stay } from "./presence.ts";
import { commandOf, holdsSecret, SAY, type Who } from "./words.ts";

// One question from hearing it to its answer, as plain state: `step` takes what happened and when, and says what to do. It holds no
// clock and calls nothing. A lost state is safe: nothing held is shared, and the owner is asked again whether they are there.

export type Event =
  /** A final caption line, or a chat message. */
  | { kind: "line"; key: string; person: Person; text: string; typed: boolean }
  /** A caption that is still being revised: that person is still speaking. */
  | { kind: "talking"; person: Person }
  | { kind: "people"; people: Person[] | null }
  /** The owner's taps, from their own chat. */
  | { kind: "here" }
  | { kind: "share"; id: string; yes: boolean }
  | { kind: "read"; id: string; reading: Reading }
  | { kind: "found"; id: string; text: string | undefined }
  /** The answer has been given, aloud or in the chat. */
  | { kind: "given"; id: string }
  | { kind: "tick" };

export type Action =
  | { kind: "think"; id: string; asked: Asked }
  | { kind: "look_up"; id: string; question: string; what: string }
  /** `final`: the answer itself, whose `given` is awaited. */
  | { kind: "reply"; id: string; text: string; typed: boolean; final: boolean }
  | { kind: "ask_here" }
  | { kind: "ask_share"; id: string; person: string; question: string; words: string }
  | { kind: "withdraw_share"; id: string }
  | { kind: "note_question"; id: string; person: string; question: string }
  | { kind: "notes"; on: boolean }
  | { kind: "leave" };

/** Words being gathered: a question may go on over several lines. */
type Draft = { id: string; person: Person; typed: boolean; parts: { key: string; text: string; rest: string }[]; until: number; owner: Presence; before?: Asked["before"] };
type Stage =
  | { at: "heard" | "thinking" | "replying" }
  /** Waiting for the owner's "I'm here", for the look-up, or for Share in call. */
  | { at: "asking" | "looking"; until: number }
  | { at: "sharing"; until: number; words: string };
type Question = { id: string; person: Person; typed: boolean; text: string; before: Asked["before"]; owner: Presence; stage: Stage; found?: string; answer?: string; checked?: true };
export type State = { people: Person[]; stay: Stay; drafts: Draft[]; questions: Question[]; last?: { person: string; typed: boolean; question: string; answer: string; at: number }; used: string[] };

export const start = (): State => ({ people: [], stay: { named: [], here: false }, drafts: [], questions: [], used: [] });

/** How long the owner's taps and a look-up are waited for. */
const WAIT_MS = 2 * 60_000;
/** After words that sound unfinished, and after the name alone. */
const PAUSE_MS = 2_000;
const NAME_ONLY_MS = 8_000;
const FOLLOW_MS = 15_000;
const USED_MAX = 200;

export function step(s: State, e: Event, now: number, who: Who): Action[] {
  const out: Action[] = [];
  const reply = (q: Pick<Question, "id" | "typed">, text: string, final: boolean) => out.push({ kind: "reply", id: q.id, text, typed: q.typed, final });
  const drop = (q: Question) => {
    if (q.stage.at === "sharing") out.push({ kind: "withdraw_share", id: q.id });
    s.questions = s.questions.filter((x) => x !== q);
  };
  const answer = (q: Question, text: string) => {
    q.answer = holdsSecret(text) ? SAY.secret : text;
    q.stage = { at: "replying" };
    reply(q, q.answer, true);
  };
  const think = (q: Question) => {
    q.stage = { at: "thinking" };
    out.push({ kind: "think", id: q.id, asked: { person: q.person.name, text: q.text, there: q.owner === "there", before: q.before, found: q.found } });
  };
  const check = (q: Question) => {
    if (!q.checked) reply(q, SAY.check, false);
    q.checked = true;
  };
  const decline = (q: Question) => {
    out.push({ kind: "note_question", id: q.id, person: q.person.name, question: q.text });
    answer(q, SAY.away(who));
  };

  /** It needs the owner there. Their name was in the call when it was asked, so they are asked once per stay whether that is them. */
  const needsOwner = (q: Question) => {
    if (q.owner === "away" || presence(s.stay) === "away") return decline(q);
    if (s.stay.here) {
      q.owner = "there";
      return think(q);
    }
    if (s.stay.asked === undefined) {
      s.stay.asked = now;
      out.push({ kind: "ask_here" });
    }
    const until = s.stay.asked + WAIT_MS;
    if (now >= until) return decline(q);
    check(q);
    q.stage = { at: "asking", until };
  };

  const read = (q: Question, r: Reading) => {
    const there = q.owner === "there";
    switch (r.outcome) {
      case "none":
        return q.checked ? answer(q, SAY.failed) : drop(q);
      case "failed":
        return answer(q, SAY.failed);
      case "secret":
        return answer(q, SAY.secret);
      case "owner":
        return there ? answer(q, SAY.theirs(who)) : needsOwner(q);
      case "look_up":
        if (!there) return needsOwner(q);
        if (q.found !== undefined) return answer(q, SAY.notFound);
        check(q);
        q.stage = { at: "looking", until: now + WAIT_MS };
        out.push({ kind: "look_up", id: q.id, question: q.text, what: r.text });
        return;
      case "answer":
        if (!r.sensitive || holdsSecret(r.text)) return answer(q, r.text);
        if (!there) return needsOwner(q);
        q.stage = { at: "sharing", until: now + WAIT_MS, words: r.text };
        out.push({ kind: "ask_share", id: q.id, person: q.person.name, question: q.text, words: r.text });
        reply(q, SAY.asked(who), false);
        return;
      default:
        r.outcome satisfies never;
    }
  };

  const hear = (l: Extract<Event, { kind: "line" }>) => {
    const from = idOf(l.person);
    const names = s.people.filter((p) => idOf(p) !== from).map((p) => p.name);
    const c = called(l.text, who.assistant, names);
    const again = s.drafts.flatMap((d) => d.parts).find((p) => p.key === l.key);
    if (again) Object.assign(again, { text: c?.text ?? l.text, rest: c?.rest ?? l.text });
    if (again || s.used.includes(l.key)) return;
    let draft = s.drafts.find((d) => idOf(d.person) === from && d.typed === l.typed);
    const last = s.last && s.last.person === from && s.last.typed === l.typed && now - s.last.at <= FOLLOW_MS ? s.last : undefined;
    if (c || (!draft && last && followsUp(l.text, names))) {
      s.drafts = s.drafts.filter((d) => d !== draft);
      draft = { id: l.key, person: l.person, typed: l.typed, parts: [], until: 0, owner: "away", ...(last ? { before: { question: last.question, answer: last.answer } } : {}) };
      s.drafts.push(draft);
    }
    if (!draft) return;
    s.used = [...s.used.slice(1 - USED_MAX), l.key];
    draft.parts.push({ key: l.key, text: c?.text ?? l.text, rest: c?.rest ?? l.text });
    draft.owner = presence(s.stay);
    const said = draft.parts.some((p) => p.rest);
    draft.until = now + (!said ? NAME_ONLY_MS : l.typed || /[.?!。？！؟]["')]*$/.test(l.text.trim()) ? 0 : PAUSE_MS);
  };

  /** The words are complete: a request code handles itself, or a question, which replaces an unanswered one from the same person. */
  const close = (d: Draft) => {
    const rest = d.parts.map((p) => p.rest).filter(Boolean).join(" ");
    if (!sentences(rest).length) return;
    const command = commandOf(rest);
    if (command === "leave") {
      for (const q of s.questions) drop(q);
      s.drafts = [];
      out.push({ kind: "leave" });
    } else if (command === "can") reply(d, SAY.can(who, d.owner === "away"), false);
    else if (command) {
      out.push({ kind: "notes", on: command === "resume" });
      reply(d, command === "resume" ? SAY.resumed : SAY.paused, false);
    } else {
      for (const q of s.questions) if (idOf(q.person) === idOf(d.person) && q.stage.at !== "replying") drop(q);
      s.questions.push({ id: d.id, person: d.person, typed: d.typed, text: d.parts.map((p) => p.text).join(" "), before: d.before, owner: d.owner, stage: { at: "heard" } });
    }
  };

  /** What time alone brings: finished drafts, waits that ran out, and the next question once none is open. */
  const pass = () => {
    const done = s.drafts.filter((d) => d.until <= now);
    s.drafts = s.drafts.filter((d) => d.until > now);
    for (const d of done) close(d);
    for (const q of s.questions) {
      if (!("until" in q.stage) || now < q.stage.until) continue;
      if (q.stage.at === "asking") decline(q);
      else if (q.stage.at === "looking") answer(q, SAY.notFound);
      else drop(q);
    }
    const next = s.questions[0];
    if (next?.stage.at === "heard") think(next);
  };

  pass();
  const q = "id" in e ? s.questions.find((x) => x.id === e.id) : undefined;
  switch (e.kind) {
    case "line":
      hear(e);
      break;
    case "talking":
      for (const d of s.drafts) if (!d.typed && idOf(d.person) === idOf(e.person)) d.until = Math.max(d.until, now + PAUSE_MS);
      break;
    case "people":
      s.people = e.people ?? [];
      s.stay = stayed(s.stay, e.people, who.owner);
      if (presence(s.stay) === "away") for (const x of s.questions) if (x.stage.at === "asking") decline(x);
      break;
    case "here":
      s.stay.here = s.stay.named.length > 0;
      if (s.stay.here) for (const x of s.questions) if (x.stage.at === "asking") needsOwner(x);
      break;
    case "share":
      if (q?.stage.at === "sharing") e.yes ? answer(q, q.stage.words) : drop(q);
      break;
    case "read":
      if (q?.stage.at === "thinking") read(q, e.reading);
      break;
    case "found":
      if (q?.stage.at !== "looking") break;
      if (e.text?.trim()) {
        q.found = e.text;
        think(q);
      } else answer(q, SAY.notFound);
      break;
    case "given":
      if (q?.stage.at !== "replying") break;
      s.last = { person: idOf(q.person), typed: q.typed, question: q.text, answer: q.answer ?? "", at: now };
      drop(q);
      break;
    case "tick":
      break;
    default:
      e satisfies never;
  }
  pass();
  return out;
}
