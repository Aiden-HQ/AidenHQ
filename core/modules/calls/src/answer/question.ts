import { called, followsUp, maybeCalled, plainWords, sentences, smallTalk } from "./address.ts";
import { MODEL_MS, type Asked, type Doubt, type Reading } from "./model.ts";
import { byOwner, idOf, named, presence, type Person, type Presence } from "./presence.ts";
import { allows, commandOf, fromQuestion, SAY, type Who } from "./words.ts";

// One question from hearing it to its answer, as plain state: `step` takes what happened and when, and says what to do. It holds no
// clock and calls nothing. A lost state is safe: nothing held is shared, and the owner is asked again whether they are there.

export type Event =
  /** A final caption line, or a chat message. */
  | { kind: "line"; key: string; person: Person; text: string; typed: boolean; /** Said while notes were paused. */ off?: true; /** It turned the notes on or off. */ notes?: boolean }
  /** Nothing said can be heard. */
  | { kind: "deaf" }
  /** A caption that is still being revised: that person is still speaking. */
  | { kind: "talking"; person: Person }
  | { kind: "people"; people: Person[] | null; /** One other person is there, for sure: Meet may not show everybody. */ pair?: boolean }
  /** The owner's taps, from their own chat, each with the id of what was asked. */
  | { kind: "here"; id: string }
  | { kind: "not_here"; id: string }
  | { kind: "share"; id: string; yes: boolean }
  /** The call was told that the owner is asked whether an answer may be shared. */
  | { kind: "asked"; id: string }
  /** The owner could not be asked. */
  | { kind: "unasked"; id: string }
  | { kind: "read"; id: string; reading: Reading }
  | { kind: "found"; id: string; text: string | undefined }
  /** The answer was given aloud or in the chat, or (`reached` false) could not be. */
  | { kind: "given"; id: string; reached: boolean }
  /** A `still` had its turn. */
  | { kind: "waited"; id: string }
  | { kind: "tick" };

export type Action =
  | { kind: "think"; id: string; asked: Asked }
  | { kind: "look_up"; id: string; question: string; what: string; status: boolean }
  /** `final`: the answer itself, whose `given` is awaited. */
  | { kind: "reply"; id: string; text: string; typed: boolean; final: boolean }
  /** Says that the look-up goes on, if it still does by then. */
  | { kind: "still"; id: string }
  /** `lasts`: a tap still counts later in the call, not only for this question. */
  | { kind: "ask_here"; id: string; typed: boolean; lasts: boolean }
  /** Said in the call to be asked only once it is. */
  | { kind: "ask_share"; id: string; typed: boolean; words: string }
  | { kind: "withdraw_share"; id: string }
  | { kind: "remember"; photo: string }
  | { kind: "note_question"; id: string; person: string; question: string }
  | { kind: "deaf" }
  | { kind: "notes"; id: string; typed: boolean; on: boolean }
  | { kind: "leave" };

/** Words being gathered: a question may go on over several lines. */
type Draft = { id: string; person: Person; typed: boolean; parts: { key: string; text: string; rest: string }[]; ends: number; owner: Presence; before?: Asked["before"]; doubt?: Doubt; off?: true; /** It answered to its name alone, and waits for the rest. */ called?: true };
type Stage =
  /** Its turn to think is due (`heard`) or its words are ready to be given. */
  | { at: "heard" }
  | { at: "ready"; words: string; approved?: true }
  /** It has the turn: one question at a time. */
  | { at: "thinking"; ends: number }
  | { at: "replying" }
  /** It steps aside for the owner's tap, the look-up, or Share in call. */
  | { at: "asking"; ends: number }
  /** `still`: when it next says that it is still looking. */
  | { at: "looking"; ends: number; still: number }
  | { at: "sharing"; ends: number; words: string; /** Set once they were asked in the call: until then a yes or no of theirs needs no name. */ heeds?: number };
type Question = { id: string; person: Person; typed: boolean; text: string; before: Asked["before"]; doubt: Doubt | undefined; off: true | undefined; owner: Presence; stage: Stage; found?: string; answer?: string; about?: string; /** What it said while they wait: from then on it owes them an answer. */ checked?: string; /** The question to the owner it waits on. */ card?: string; between?: true; parts: Draft["parts"]; /** When the last of its words came. */ heard: number };
/** `owner`: the participant the owner said they are, and `photo` the picture they had. `asked`: the one they were last asked about. `others`: those the owner said are somebody else. */
export type State = { people: Person[]; pair?: boolean | undefined; owner?: string; photo?: string | undefined; others: string[]; asked?: { id: string; ref: string; at: number }; drafts: Draft[]; questions: Question[]; last?: { person: string; typed: boolean; question: string; answer: string; at: number }; used: string[]; /** When somebody last spoke. */ spoke?: number };

export const start = (photo?: string): State => ({ people: [], photo, others: [], drafts: [], questions: [], used: [] });

/** How long the owner's taps are waited for. */
const TAP_MS = 2 * 60_000;
const LOOK_UP_MS = 90_000;
/** People waiting for a look-up in silence hear this often that it goes on; while they talk, nothing is said. */
const STILL_MS = 15_000;
const SILENCE_MS = 5_000;
/** After a finished line with no full stop, the name alone among them: captions already waited for the words to settle. */
const PAUSE_MS = 1_000;
/** After the name alone, whose request often follows a breath later. */
const NAME_MS = 2_000;
/** After words still being revised. */
const TALKING_MS = 2_000;
/** After the name alone, how long that person's next line may be what they want. */
export const NAMED_MS = 15_000;
const FOLLOW_MS = 15_000;
/** Words this soon after a question, from the same person, before anything was said back, go on with it: people pause in mid-sentence. */
const GOES_ON_MS = 4_000;
/** After asking aloud whether it may share, how long the owner's yes or no needs no name. */
const HEEDS_MS = 20_000;
const USED_MAX = 200;

export function step(s: State, e: Event, now: number, who: Who): Action[] {
  const out: Action[] = [];
  const maybeOwner = () => s.people.filter((p) => p.ref === undefined || !s.others.includes(p.ref));
  const known = () => ({ ref: s.owner, photo: s.photo });
  const ownerNow = () => presence(maybeOwner(), who.owner, known());
  const isOwner = (p: Person) => byOwner(p, maybeOwner(), who.owner, known());
  /** With one other person there, whatever is said is said to the assistant. */
  const alone = () => s.pair === true;
  const reply = (q: Pick<Question, "id" | "typed">, text: string, final: boolean) => out.push({ kind: "reply", id: q.id, text, typed: q.typed, final });
  const drop = (q: Question) => {
    if (q.stage.at === "sharing") out.push({ kind: "withdraw_share", id: q.id });
    s.questions = s.questions.filter((x) => x !== q);
  };
  const give = (q: Question, text: string, approved?: true) => {
    const words = q.between && !approved && !alone() ? `${SAY.about(q.about, q.person.name)}${text}` : text;
    q.answer = words;
    q.stage = { at: "replying" };
    reply(q, words, true);
  };
  /** Given at once by the question that has the turn, and at the next free turn by one that had stepped aside. */
  const answer = (q: Question, text: string) => {
    if (q.stage.at === "thinking") give(q, text);
    else q.stage = { at: "ready", words: text };
  };
  const think = (q: Question) => {
    q.stage = { at: "thinking", ends: now + MODEL_MS };
    out.push({ kind: "think", id: q.id, asked: { person: q.person.name, text: q.text, there: q.owner === "there", before: q.before, own: isOwner(q.person) || undefined, owed: q.checked ? true : undefined, doubt: q.doubt, off: q.off, found: q.found } });
  };
  const check = (q: Question, words: string) => {
    if (q.checked !== words) reply(q, words, false);
    q.checked = words;
  };
  const leaveToOwner = (q: Question, text: string) => {
    if (!q.off) out.push({ kind: "note_question", id: q.id, person: q.person.name, question: q.text });
    answer(q, text);
  };
  const decline = (q: Question) => leaveToOwner(q, SAY.away(who, !q.off));
  const miss = (q: Question) => leaveToOwner(q, SAY.missed(who, !q.off, isOwner(q.person)));

  /**
   * It needs the owner there. Someone with their name was, so they are asked: once for a participant the page can tell apart, and
   * for this question alone when it can't (two of that name, or no `ref`).
   */
  const needsOwner = (q: Question) => {
    const seen = ownerNow();
    if (q.owner === "away" || seen === "away") return decline(q);
    if (seen === "there") {
      q.owner = "there";
      q.stage = { at: "heard" };
      return;
    }
    const [one, ...more] = named(maybeOwner(), who.owner);
    const ref = more.length ? undefined : one?.ref;
    const before = ref !== undefined && s.asked?.ref === ref ? s.asked : undefined;
    if (!before) {
      // Said in the call once it is asked.
      out.push({ kind: "ask_here", id: q.id, typed: q.typed, lasts: ref !== undefined });
      q.checked = SAY.tap(who);
      if (ref !== undefined) s.asked = { id: q.id, ref, at: now };
    }
    const ends = (before?.at ?? now) + TAP_MS;
    if (now >= ends) return decline(q);
    check(q, SAY.tap(who));
    q.card = before?.id ?? q.id;
    q.stage = { at: "asking", ends };
  };

  const read = (q: Question, r: Reading) => {
    const there = q.owner === "there";
    // With the memory in reach, a subject may only repeat the question: it can be said without the owner's tap.
    if (r.about && (!there || fromQuestion(r.about, q.text))) q.about ??= r.about;
    switch (r.outcome) {
      case "none":
        return q.checked ? miss(q) : drop(q);
      case "failed":
        return q.doubt && !q.checked ? drop(q) : miss(q);
      case "secret":
        return answer(q, SAY.never);
      case "owner":
        return there ? answer(q, SAY.theirs(who)) : needsOwner(q);
      case "look_up":
      case "status":
        if (!there) return needsOwner(q);
        if (q.found !== undefined || q.off) return miss(q);
        check(q, SAY.check);
        q.stage = { at: "looking", ends: now + LOOK_UP_MS, still: now + STILL_MS };
        out.push({ kind: "look_up", id: q.id, question: q.text, what: r.text, status: r.outcome === "status" });
        return;
      case "answer": {
        // What the owner asks for, they want said there.
        if (!r.sensitive || isOwner(q.person)) return answer(q, r.text);
        if (!there) return needsOwner(q);
        // The owner sees the exact words, so these name the subject whatever is said meanwhile.
        const words = `${SAY.about(q.about ?? (r.about || undefined), q.person.name)}${r.text}`;
        q.stage = { at: "sharing", ends: now + TAP_MS, words };
        out.push({ kind: "ask_share", id: q.id, typed: q.typed, words });
        return;
      }
      default:
        r.outcome satisfies never;
    }
  };

  const talked = () => {
    for (const x of s.questions) if (x.checked) x.between = true;
  };

  const hear = (l: Extract<Event, { kind: "line" }>) => {
    const from = idOf(l.person);
    const names = s.people.filter((p) => idOf(p) !== from).map((p) => p.name);
    const c = called(l.text, who.assistant, names) ?? (alone() ? undefined : maybeCalled(l.text, who.assistant, names));
    const again = s.drafts.flatMap((d) => d.parts).find((p) => p.key === l.key);
    if (again) Object.assign(again, { text: c?.text ?? l.text, rest: c?.rest ?? l.text });
    if (again || s.used.includes(l.key)) return;
    // With two answers waiting, a yes could mean either: those take the tap.
    const [asked, another] = s.questions.filter((q) => q.stage.at === "sharing");
    if (asked?.stage.at === "sharing" && asked.stage.heeds !== undefined && !another && l.notes === undefined && isOwner(l.person)) {
      const yes = (c && !c.unsure) || now <= asked.stage.heeds ? allows(c?.rest || l.text, who.assistant) : undefined;
      if (yes !== undefined) {
        s.used = [...s.used.slice(1 - USED_MAX), l.key];
        out.push({ kind: "withdraw_share", id: asked.id });
        if (yes) asked.stage = { at: "ready", words: asked.stage.words, approved: true };
        else {
          reply(asked, SAY.kept, false);
          s.questions = s.questions.filter((q) => q !== asked);
        }
        return;
      }
    }
    talked();
    // Somebody else has the floor: from here a plain yes may be the answer to them.
    if (!isOwner(l.person)) for (const x of s.questions) if (x.stage.at === "sharing" && x.stage.heeds !== undefined) x.stage.heeds = 0;
    // Once somebody else speaks, the talk has moved on from its last answer.
    if (s.last && s.last.person !== from) delete s.last;
    let draft = s.drafts.find((d) => idOf(d.person) === from && d.typed === l.typed);
    if (l.notes !== undefined) {
      s.drafts = s.drafts.filter((d) => d !== draft);
      s.used = [...s.used.slice(1 - USED_MAX), l.key];
      out.push({ kind: "notes", id: l.key, typed: l.typed, on: l.notes });
      return;
    }
    const last = s.last && s.last.person === from && s.last.typed === l.typed && now - s.last.at <= FOLLOW_MS ? s.last : undefined;
    const open = c || draft || l.typed || smallTalk(l.text) ? undefined : s.questions.find((q) => idOf(q.person) === from && !q.typed && !q.checked && (q.stage.at === "heard" || q.stage.at === "thinking") && now - q.heard <= GOES_ON_MS);
    const doubt = c ? (c.unsure ? "misheard" : undefined) : draft || open ? undefined : alone() ? (smallTalk(l.text) ? undefined : "alone") : last && followsUp(l.text, names) ? "follows" : undefined;
    if ((c && !(c.unsure && draft)) || (!c && doubt)) {
      s.drafts = s.drafts.filter((d) => d !== draft);
      draft = { id: l.key, person: l.person, typed: l.typed, parts: [], ends: 0, owner: "away", ...(doubt ? { doubt } : {}), ...(last ? { before: { question: last.question, answer: last.answer } } : {}) };
      s.drafts.push(draft);
    }
    if (open) {
      drop(open);
      draft = { id: l.key, person: open.person, typed: false, parts: open.parts, ends: 0, owner: open.owner, before: open.before, ...(open.doubt ? { doubt: open.doubt } : {}), ...(open.off ? { off: true as const } : {}) };
      s.drafts.push(draft);
    }
    if (!draft) return;
    s.used = [...s.used.slice(1 - USED_MAX), l.key];
    draft.parts.push({ key: l.key, text: c?.text ?? l.text, rest: c?.rest ?? l.text });
    draft.owner = ownerNow();
    if (l.off) draft.off = true;
    const said = draft.parts.some((p) => p.rest);
    draft.ends = now + (!said ? NAME_MS : l.typed || /[.?!。？！؟]["')]*$/.test(l.text.trim()) ? 0 : PAUSE_MS);
  };

  /** The words are complete: a request code handles itself, or a question. Asked again before it was read, the newer one counts, unless they were told to wait for the first. */
  const close = (d: Draft) => {
    const rest = d.parts.map((p) => p.rest).filter(Boolean).join(" ");
    if (!sentences(rest).length) {
      if (d.called || d.doubt) return;
      reply(d, SAY.yes, false);
      s.drafts.push({ ...d, called: true, ends: now + NAMED_MS - NAME_MS });
      return;
    }
    const command = d.doubt && !(d.doubt === "alone" && plainWords(rest).length > 1) ? undefined : commandOf(rest);
    if (command === "leave") {
      for (const q of s.questions) drop(q);
      s.drafts = [];
      out.push({ kind: "leave" });
    } else if (command === "can") reply(d, SAY.can(who, d.owner === "away"), false);
    else {
      for (const q of s.questions) if (idOf(q.person) === idOf(d.person) && !q.checked && (q.stage.at === "heard" || q.stage.at === "thinking")) drop(q);
      s.questions.push({ id: d.id, person: d.person, typed: d.typed, text: d.parts.map((p) => p.text).join(" "), before: d.before, doubt: d.doubt, off: d.off, owner: d.owner, stage: { at: "heard" }, parts: d.parts, heard: now });
    }
  };

  /** What time alone brings: finished drafts, waits that ran out, and the turn of the first question asked that can use it. */
  const pass = () => {
    const done = s.drafts.filter((d) => d.ends <= now);
    s.drafts = s.drafts.filter((d) => d.ends > now);
    for (const d of done) close(d);
    for (const q of s.questions) {
      if (!("ends" in q.stage) || now < q.stage.ends) continue;
      if (q.stage.at === "asking") decline(q);
      else if (q.stage.at === "sharing") drop(q);
      else miss(q);
    }
    if (s.questions.some((q) => q.stage.at === "thinking" || q.stage.at === "replying")) return;
    const next = s.questions.find((q) => q.stage.at === "heard" || q.stage.at === "ready");
    if (next?.stage.at === "ready") give(next, next.stage.words, next.stage.approved);
    else if (next) think(next);
    else if (e.kind === "tick" && now - (s.spoke ?? 0) >= SILENCE_MS) {
      const waits = s.questions.flatMap((q) => (q.stage.at === "looking" && !q.typed ? [{ q, stage: q.stage }] : []));
      const due = waits.find((x) => now >= x.stage.still);
      if (!due) return;
      for (const x of waits) x.stage.still = now + STILL_MS;
      due.stage.still = Infinity;
      out.push({ kind: "still", id: due.q.id });
    }
  };

  if ((e.kind === "line" && !e.typed) || e.kind === "talking") s.spoke = now;
  pass();
  const q = "id" in e ? s.questions.find((x) => x.id === e.id) : undefined;
  switch (e.kind) {
    case "line":
      hear(e);
      break;
    case "talking":
      for (const d of s.drafts) if (!d.typed && idOf(d.person) === idOf(e.person)) d.ends = Math.max(d.ends, now + TALKING_MS);
      break;
    case "people":
      s.people = e.people ?? [];
      s.pair = e.pair;
      if (ownerNow() === "away") for (const x of s.questions) if (x.stage.at === "asking") decline(x);
      break;
    case "here":
      if (s.asked?.id === e.id) {
        s.owner = s.asked.ref;
        const photo = s.people.find((p) => p.ref === s.owner)?.photo;
        if (photo !== undefined && photo !== s.photo) out.push({ kind: "remember", photo: (s.photo = photo) });
        if (ownerNow() === "there") for (const x of s.questions) if (x.stage.at === "asking") needsOwner(x);
      } else if (q?.stage.at === "asking") {
        q.owner = "there";
        q.stage = { at: "heard" };
      }
      break;
    case "not_here":
      // Whoever has their name there is somebody else: that participant is not asked about again.
      if (s.asked?.id === e.id) s.others.push(s.asked.ref);
      for (const x of s.questions) if (x.stage.at === "asking" && x.card === e.id) decline(x);
      break;
    case "share":
      if (q?.stage.at === "sharing") e.yes ? (q.stage = { at: "ready", words: q.stage.words, approved: true }) : drop(q);
      break;
    case "asked":
      if (q?.stage.at === "sharing") q.stage.heeds = now + HEEDS_MS;
      break;
    case "unasked":
      if (s.asked?.id === e.id) delete s.asked;
      if (q?.stage.at === "asking") decline(q);
      else if (q?.stage.at === "sharing") miss(q);
      break;
    case "read":
      if (q?.stage.at === "thinking") read(q, e.reading);
      break;
    case "found":
      if (q?.stage.at !== "looking") break;
      if (e.text?.trim()) {
        q.found = e.text;
        q.stage = { at: "heard" };
      } else miss(q);
      break;
    case "given":
      if (q?.stage.at !== "replying") break;
      if (e.reached) s.last = { person: idOf(q.person), typed: q.typed, question: q.text, answer: q.answer ?? "", at: now };
      drop(q);
      talked();
      break;
    case "waited":
      if (q?.stage.at === "looking") q.stage.still = now + STILL_MS;
      break;
    case "deaf":
      out.push({ kind: "deaf" });
      break;
    case "tick":
      break;
    default:
      e satisfies never;
  }
  pass();
  return out;
}
