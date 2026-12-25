import { plainWords, sentences } from "./address.ts";

// The fixed things the assistant says in a call, and the few requests code handles by itself.

export type Who = { assistant: string; owner: string };

const owner = (w: Who) => w.owner || "my owner";
export const SAY = {
  check: "I'm looking that up, I'll have an answer for you soon.",
  still: "Still looking, one moment.",
  /** To its name alone. */
  yes: "Yes?",
  /** The owner's tap is needed before anything of theirs is used. */
  tap: (w: Who) => `${owner(w)}, tap Yes in the message I sent you, and I'll answer.`,
  inChat: "I've put that in the chat.",
  toOwner: (w: Who) => `That's better read, so I've sent it to ${owner(w)}'s chat with me.`,
  never: "I never share passwords or keys.",
  paused: "Okay, I've paused the notes.",
  resumed: "Okay, I'm taking notes again.",
  deaf: "I can't hear right now, please type to me.",
  /** `noted`: not while notes are paused. */
  missed: (w: Who, noted: boolean, own: boolean) => `Sorry, I couldn't get that.${!noted ? "" : own ? " I've noted it for after the call." : ` I've noted it as a question for ${owner(w)}.`}`,
  /** Opens an answer that comes after other talk. */
  about: (subject: string | undefined, person: string) => (subject ? `On ${subject}: ` : `Back to ${person}'s question: `),
  /** Somebody else asked for something sensitive. */
  asked: (w: Who) => `${owner(w)}, can I share that? Say yes or no, or tap in the message I sent you.`,
  kept: "Okay, I'll keep that private.",
  away: (w: Who, noted: boolean) => `I can't answer that while ${owner(w)} isn't here.${noted ? " I've noted it as a question for them." : ""}`,
  theirs: (w: Who) => `That's one for ${owner(w)} to answer.`,
  can: (w: Who, away: boolean) =>
    away
      ? `While ${owner(w)} isn't here I take notes, tasks and questions for them, and answer from this call and general knowledge. I can't use their private information or agree to anything for them.`
      : `I take notes and tasks, answer questions and look things up for ${owner(w)}. You can also say "${w.assistant}, pause notes" or "${w.assistant}, leave".`,
};

/** What `owner.question` refuses: control, direction and invisible characters, but not the ones that join letters and emoji. */
const HIDDEN = /(?![\u200C\u200D\uFE0E\uFE0F])[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029\uFFF9-\uFFFB\p{Default_Ignorable_Code_Point}]/gu;

/** Words as a person may be shown them before a tap: nothing hidden or reordered, and at most `bytes` long as sent. */
export function shown(text: string, bytes: number): string {
  let t = text.replace(HIDDEN, "").trim();
  while (new TextEncoder().encode(JSON.stringify(t)).length > bytes) t = `${Array.from(t).slice(0, -20).join("")}…`;
  return t;
}

const SMALL = new Set(["the", "a", "an", "of", "for", "with", "on", "in", "to", "and"]);
/** A subject made only of the question's own words gives nothing away. */
export const fromQuestion = (subject: string, question: string): boolean => {
  const asked = new Set(plainWords(question));
  return plainWords(subject).every((w) => SMALL.has(w) || asked.has(w));
};

const YES = /^(yes|yeah|yep|yup|sure|of course|absolutely|go ahead|go for it|please do|do it|share (it|that)|you can share|you can)( (yes|and|sure|please|of course|go ahead|go for it|do it|you can|share|it|that|this|with|them|everyone|thanks|thank you))*$/;
const NO = /^(no|nope|nah|not|don't|do not|please don't|keep (it|that|this) private|never mind)( |$)(?!problem)/;
/** The owner's word on sharing, or undefined when it is about something else. */
export function allows(words: string, assistant: string): boolean | undefined {
  const skip = new Set(["um", "uh", "oh", "well", "so", ...plainWords(assistant)]);
  const said = plainWords(words).filter((w) => !skip.has(w));
  const plain = said.join(" ").replace(/^(ok|okay|and) (?=.)/, "");
  if (YES.test(plain)) return true;
  return NO.test(plain) && said.length <= 8 ? false : undefined;
}

export type Command = "leave" | "can";
const COMMANDS: [Command, RegExp][] = [
  ["leave", /^(please |can you |could you |you can |you may |just )*(leave|go away|hang up|drop off|get out|exit|you can go)( (now|please|us|this|the|of|here|call|meeting|room|thanks|thank you))*$/],
  // "leave" alone, as transcripts mishear it.
  ["leave", /^(lee|leigh|leaf|leaves|live)$/],
  ["can", /^(so )?(what can you do|what do you do|how can you help|what are you able to do)( (here|for us|for me|in this call|exactly))*$/],
];

const PAUSE = /^(please |can you |could you )?(pause|stop) (the |taking |your )?notes?( taking)?( (now|please|for a (while|moment|minute)))*$/;
const RESUME = /^(please |can you |could you )?(resume|restart|start) (the |taking |your )?notes?( taking)?( (now|again|please))*$/;

const firstSaid = (rest: string) => plainWords(sentences(rest)[0] ?? "").join(" ");
/** The request without the name. "leave the budget as it is" is no command. */
export function commandOf(rest: string): Command | undefined {
  const said = firstSaid(rest);
  return COMMANDS.find(([, is]) => is.test(said))?.[0];
}
/** Whether it asks for notes on (true) or off, if either. */
export function notesOf(rest: string): boolean | undefined {
  const said = firstSaid(rest);
  return PAUSE.test(said) ? false : RESUME.test(said) ? true : undefined;
}

/** About 20 seconds of speech. */
const SPOKEN_MAX = 300;
/** Typed is answered typed. Asked aloud is answered aloud, with links and long answers in the chat, or the owner's own where the call's takes none. */
export function delivery(w: Who, text: string, typed: boolean, chatWorks: boolean): { chat?: string; owner?: string; say?: string } {
  if (typed && chatWorks) return { chat: text };
  if (text.length <= SPOKEN_MAX && !/https?:\/\/|\bwww\./i.test(text)) return { say: text };
  return chatWorks ? { chat: text, say: SAY.inChat } : { owner: text, say: SAY.toOwner(w) };
}

const KEYS = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abeprs]-[\w-]{10,}|(AKIA|ASIA)[0-9A-Z]{16}|AIza[\w-]{30,}|ahq[a-z]?_[\w.-]{16,}|eyJ[\w-]{10,}\.[\w-]{10,})/;
const WORDED = /\b(password|passcode|passphrase|pin|api key|secret key|access token)( code)?( for [^.]{1,40}?)?( is|:|=) ?(?=\S*\d)\S{4,}/i;
/** The net under the model's own "secret": a password or key never leaves, whoever says yes. */
export const holdsSecret = (text: string): boolean => KEYS.test(text) || WORDED.test(text);
