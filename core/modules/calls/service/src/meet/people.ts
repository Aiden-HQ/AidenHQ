// Who is in the call, from the video tiles, and which of them a caption or message belongs to. Runs in the page.
import type { z } from "zod";
import type { Person } from "../../../src/contract.ts";
import { all, byIcon, label, lines, words } from "./dom.ts";

export type Who = z.infer<typeof Person>;

const TILE = "[data-participant-id]";
/** Meet's mark on its own tile. Its value is what Meet calls you in the page's language ("You"). */
const SELF = "[data-self-name]";
/** Pictures of one account differ only in the size asked for, after the "=". */
const photo = (el: Element) => el.querySelector("img")?.src.split("=")[0];

const idOf = (tile: Element) => tile.getAttribute("data-participant-id") ?? "";
const nameOf = (tile: HTMLElement) => words(tile.querySelector<HTMLElement>("span.notranslate")?.innerText).slice(0, 200) || (lines(tile)[0] ?? "").slice(0, 200);

let account: string | undefined;
/** The name of the account Aiden is signed in with, which its own tile shows. */
export const iAm = (name: string): void => void (account = name || undefined);

let me: string | undefined;
/** Aiden's own tile: the marked one, else the only one under its account's name, else the one it was before. */
function selfId(): string | undefined {
  const mark = document.querySelector(SELF);
  const tile = mark?.closest(TILE) ?? mark?.querySelector(TILE);
  const [only, another] = tile || !account ? [] : [...tiles()].filter(([, t]) => nameOf(t) === account);
  return (me = tile ? idOf(tile) : only && !another ? only[0] : me);
}

/** One for each device in the call, Aiden's and shared screens included. Something can have several tiles; one with a name counts first. */
function tiles(): Map<string, HTMLElement> {
  const out = new Map<string, HTMLElement>();
  for (const t of all(TILE)) {
    const known = out.get(idOf(t));
    if (idOf(t) && (!known || !nameOf(known))) out.set(idOf(t), t);
  }
  return out;
}

/** A shared screen is a tile of its own, headed "Ann (Presenting)". */
const isScreen = (t: HTMLElement) => /\((presenting|presentation)\)$/i.test(nameOf(t)) || byIcon(["present_to_all", "screen_share", "computer_arrow_up"], [t]) !== undefined;

/** How many Meet says are in the call: the number on, or beside, the button for its list of people (side panel 1). */
function headcount(): number | undefined {
  const every = all("button, [role=button]");
  const button = every.find((b) => b.getAttribute("data-panel-id") === "1") ?? byIcon(["people", "people_alt", "group"], every);
  if (!button) return undefined;
  const beside = button.parentElement && button.parentElement.querySelectorAll("button, [role=button]").length === 1 ? lines(button.parentElement) : [];
  const number = [...lines(button), ...beside].find((l) => /^\d+$/.test(l)) ?? /\d+/.exec(label(button))?.[0];
  return number === undefined ? undefined : Number(number);
}

/** Meet draws a tile and changes the number a moment apart. */
const AGREE_WITHIN_MS = 1_000;
export type Present = { people: Who[] | null; complete: boolean };
let last: Present = { people: null, complete: false };
let agreed = 0;

/**
 * Everyone else whose tile Meet draws now. `complete` when they are as many as Meet says there are people: in a large call it does not
 * draw everybody. null when there is nothing to go by.
 */
export function people(): Present {
  const me = selfId();
  const drawn = [...tiles()];
  const others = drawn.filter(([id, t]) => id !== me && !isScreen(t));
  const named = others.filter(([, t]) => nameOf(t));
  const readable = me !== undefined && drawn.length > 0;
  const complete = readable && named.length === others.length && others.length + 1 === headcount();
  if (complete) agreed = performance.now();
  else if (performance.now() - agreed < AGREE_WITHIN_MS) return last;
  const seen = named.map(([ref, t]) => {
    const name = nameOf(t);
    const guest = lines(t).some((l) => l !== name && /^\(?(guest|visitor)\)?$/i.test(l));
    return { ref: ref.slice(0, 300), name, ...(guest ? { guest: true as const } : {}) };
  });
  // Without its own tile Aiden could take itself for somebody else.
  return (last = { people: readable ? seen : null, complete });
}

/** Whether a caption or message headed `name` is Aiden's own. */
export function own(el: Element, name: string): boolean {
  const marked = el.closest("[data-is-self]") ?? el.querySelector("[data-is-self]");
  if (marked) return marked.getAttribute("data-is-self") === "true";
  const me = selfId();
  const tile = me === undefined ? undefined : tiles().get(me);
  const mine = [document.querySelector(SELF)?.getAttribute("data-self-name"), tile && nameOf(tile), account, "You"];
  return mine.some((m) => m && words(m).toLowerCase() === name.toLowerCase());
}

/**
 * The person a caption or message is from. Names can be faked, so `ref` is given only when the element itself carries the id, or shows
 * an account picture that exactly one tile, of the same name, shows too.
 */
export function personOf(el: Element, name: string): Who {
  const direct = (el.closest(TILE) ?? el.querySelector(TILE))?.getAttribute("data-participant-id");
  if (direct) return { ref: direct.slice(0, 300), name };
  const pic = photo(el);
  const same = pic ? [...tiles()].filter(([, t]) => photo(t) === pic) : [];
  const [only] = same;
  return only && same.length === 1 && nameOf(only[1]) === name ? { ref: only[0].slice(0, 300), name } : { name };
}
