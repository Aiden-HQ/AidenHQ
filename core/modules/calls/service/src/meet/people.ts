// Who is in the call, from the video tiles, and which of them a caption or message belongs to. Runs in the page.
import type { z } from "zod";
import type { Person } from "../../../src/contract.ts";
import { all, byIcon, label, lines, words } from "./dom.ts";

export type Who = z.infer<typeof Person>;

const TILE = "[data-participant-id]";
/** Pictures of one account differ only in the size asked for, after the "=". */
const photo = (el: Element) => el.querySelector("img")?.src.split("=")[0];

/** The picture as proof of the account: Google gives each account its own address, and those without one a shared one. */
const proof = (el: Element): string | undefined => /^https:\/\/lh3\.googleusercontent\.com\/a-?\/(?!default)[\w-]{30,400}$/.exec(photo(el) ?? "")?.[0];

const idOf = (tile: Element) => tile.getAttribute("data-participant-id") ?? "";
const nameOf = (tile: HTMLElement) => words(tile.querySelector<HTMLElement>("span.notranslate")?.innerText).slice(0, 200) || (lines(tile)[0] ?? "").slice(0, 200);

let names: string[] = [];
/** What Aiden's own tile may be headed: Meet marks it in no other way. */
export const iAm = (...known: string[]): void => void (names = known.filter(Boolean));

let me: string | undefined;
/** The only tile under Aiden's name, or while another one has that name too, the one it was before. */
function selfId(): string | undefined {
  const [only, another] = [...tiles()].filter(([, t]) => [nameOf(t), ...lines(t)].some((l) => names.includes(l)));
  return (me = only && !another ? only[0] : me);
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

/** How many Meet says are in the call: the number on, or beside, the button for its list of people. */
function headcount(): number | undefined {
  const every = all("button, [role=button]");
  // Now a chip that names itself by another element; the page is always asked for in English.
  const chip = (b: Element) => /^people$/i.test(words(document.getElementById(b.getAttribute("aria-labelledby") ?? "")?.textContent));
  const button = every.find((b) => b.getAttribute("data-panel-id") === "1") ?? every.find(chip) ?? byIcon(["people", "people_alt", "group"], every);
  if (!button) return undefined;
  const beside = button.parentElement && button.parentElement.querySelectorAll("button, [role=button]").length === 1 ? lines(button.parentElement) : [];
  const number = [...lines(button), ...beside].find((l) => /^\d+$/.test(l)) ?? /\d+/.exec(label(button))?.[0];
  return number === undefined ? undefined : Number(number);
}

/** Meet draws a tile and changes the number a moment apart. */
const AGREE_WITHIN_MS = 1_000;
/** `alone`: nobody else is drawn, and Meet counts nobody else. `pair`: one other person is, and Meet counts no more. */
export type Present = { people: Who[] | null; alone: boolean; pair: boolean };
let last: Present = { people: null, alone: false, pair: false };
let agreed = 0;

/** Everyone else whose tile Meet draws now: in a large call it does not draw everybody. null when there is nothing to go by. */
export function people(): Present {
  const me = selfId();
  // Without its own tile Aiden could take itself for somebody else.
  const readable = me !== undefined && document.querySelector(TILE) !== null;
  const others = [...tiles()].filter(([id, t]) => id !== me && !isScreen(t));
  const named = others.filter(([, t]) => nameOf(t));
  const count = headcount();
  if (readable && named.length === others.length && others.length + 1 === count) agreed = performance.now();
  else if (performance.now() - agreed < AGREE_WITHIN_MS) return last;
  const seen = named.map(([ref, t]) => ({ ref: ref.slice(0, 300), name: nameOf(t), ...(proof(t) ? { photo: proof(t) } : {}) }));
  return (last = { people: readable ? seen : null, alone: readable && !others.length && (count ?? 1) <= 1, pair: readable && others.length === 1 && named.length === 1 && count === 2 });
}

/** The tiles that show the same account picture as this. */
function pictured(el: Element): [string, HTMLElement][] {
  const pic = photo(el);
  return pic ? [...tiles()].filter(([, t]) => photo(t) === pic) : [];
}

/** Whether a caption or message headed `name` is Aiden's own: "You", its name, or in another language the picture only its tile shows. */
export function own(el: Element, name: string): boolean {
  if ([...names, "You"].some((m) => m.toLowerCase() === name.toLowerCase())) return true;
  const [only, another] = pictured(el);
  return only !== undefined && !another && only[0] === selfId();
}

/**
 * The person a caption or message is from. Names can be faked, so `ref` is given only when the element itself carries the id, or shows
 * an account picture that exactly one tile, of the same name, shows too.
 */
export function personOf(el: Element, name: string): Who {
  const direct = (el.closest(TILE) ?? el.querySelector(TILE))?.getAttribute("data-participant-id");
  if (direct) return { ref: direct.slice(0, 300), name };
  const [only, another] = pictured(el);
  return only && !another && nameOf(only[1]) === name ? { ref: only[0].slice(0, 300), name } : { name };
}
