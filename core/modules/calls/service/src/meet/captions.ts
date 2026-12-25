// Meet's live captions as lines that are revised until final. Runs in the page.
// Portions adapted from OpenClaw (google-meet-caption-observer-source.ts, MIT); see NOTICE. Changed: read on each poll instead of
// by an observer, rows found by their pictures, and a row that goes on after a pause becomes a new line.
import { all, buttons, byLabel, icons, label, lines, words } from "./dom.ts";
import { own, personOf, type Who } from "./people.ts";

export const REGION = '[role=region][aria-label*="aption" i], [aria-live][aria-label*="aption" i]';
/** Meet still corrects a row for about this long after the last word. */
const SETTLED_MS = 1_500;
const RETRY_MS = 10_000;

export type Line = { line: string; person: Who; text: string; final: boolean };
/** One row on screen. `shown`: all its words; `said`: the ones it showed when its last line became final. */
type Row = { el: Element; name: string; line: string; text: string; shown: string[]; said: string[]; changed: number; final: boolean };

const page = crypto.randomUUID().slice(0, 8);
let rows: Row[] = [];
let count = 0;
const asked = new WeakMap<Element, number>();

/** By its name, or on a page in another language as the region that shows people's pictures and is neither the tiles nor the chat. */
const region = () =>
  all(REGION).find((r) => !r.parentElement?.closest(REGION))
  ?? (/^en/i.test(document.documentElement.lang) ? undefined : all("[role=region]").find((r) => r.querySelector("img") && !r.querySelector("[data-participant-id], [data-message-id], video")));

/** "Camera not found" and the like stand over the buttons until closed. */
const bubble = () =>
  buttons().find((b) => /^(close|dismiss|got it)$/i.test(label(b)) && /camera not found/i.test(b.parentElement?.parentElement?.innerText ?? ""));
/** The switch itself: on the page, or in a dialog that a button on the page ("Captions and translation") opens. */
function captionButton(): HTMLElement | undefined {
  const found = buttons().filter((b) => icons(b).some((i) => i.startsWith("closed_caption")) || /captions/i.test(label(b)));
  return found.find((b) => /^turn on captions$/i.test(label(b))) ?? found.find((b) => b.closest("[role=dialog]")) ?? found[0];
}

/** Turns captions on when they are off, one press a look and each button once in a while. Answers whether they are on. */
export function captionsOn(): boolean {
  if (region()) return true;
  const button = bubble() ?? captionButton();
  if (!button || button.getAttribute("aria-pressed") === "true" || /turn off/i.test(label(button))) return false;
  if (performance.now() - (asked.get(button) ?? -RETRY_MS) < RETRY_MS) return false;
  asked.set(button, performance.now());
  button.click();
  return false;
}

/** Each speaker's block: the widest element around one picture. With no pictures, each block, or the whole region. */
function blocks(root: HTMLElement): HTMLElement[] {
  const found = all("img", root).map((img) => {
    let el: HTMLElement = img;
    for (let up = el.parentElement; up && up !== root && up.querySelectorAll("img").length === 1 && !buttons(up).length; up = up.parentElement) el = up;
    return el;
  });
  if (found.length) return found;
  const children = [...root.children].filter((c): c is HTMLElement => c instanceof HTMLElement && lines(c).length > 1);
  return children.length ? children : [root];
}

/** Words alone: Meet changes capitals and commas as it goes. */
const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "");

/** What a row says beyond the words already given: after the last of them that it still shows, since Meet corrects and trims. */
function rest(said: string[], now: string[]): string {
  if (!said.length) return now.join(" ");
  for (let n = Math.min(4, said.length); n >= Math.min(2, said.length); n--) {
    const tail = said.slice(-n).map(plain).join(" ");
    // All that was said, when that is so little, stands at the start or it is not the same talk.
    for (let i = n === said.length ? 0 : now.length - n; i >= 0; i--) if (now.slice(i, i + n).map(plain).join(" ") === tail) return now.slice(i + n).join(" ");
  }
  // The said words were corrected, or Meet reused the row for something new.
  const same = said.filter((w, i) => plain(w) === plain(now[i] ?? "")).length;
  return (same >= said.length / 2 ? now.slice(said.length) : now).join(" ");
}

/** The lines that are new or changed since the last call. */
export function captions(): Line[] {
  const root = region();
  const now = performance.now();
  const out: Line[] = [];
  const give = (r: Row, final: boolean) => {
    r.final = final;
    out.push({ line: r.line, person: personOf(r.el, r.name), text: r.text.slice(0, 5_000), final });
  };
  for (const el of root ? blocks(root) : []) {
    const [name = "", ...said] = lines(el);
    const text = words(said.join(" "));
    if (!text || own(el, name)) continue;
    // Meet redraws a row as a new element now and then: the same words from the same person are the same row.
    const redrawn = (r: Row) => {
      const [had, has] = [plain(words([...r.said, r.text].join(" "))), plain(text)];
      return !r.el.isConnected && r.name === name && (has.startsWith(had) || (had.startsWith(has) && has.length > had.length / 2));
    };
    let row = rows.find((r) => r.el === el && r.name === name) ?? rows.find(redrawn);
    if (!row) {
      row = { el, name, line: `${page}-${++count}`, text: "", shown: [], said: [], changed: now, final: false };
      rows.push(row);
    }
    row.el = el;
    const next = rest(row.said, text.split(" "));
    // A shorter version of the same words comes with a redraw, not a correction.
    if (!next || row.text.startsWith(next)) continue;
    if (row.final) Object.assign(row, { line: `${page}-${++count}` });
    row.text = next;
    row.shown = text.split(" ");
    row.changed = now;
    give(row, false);
  }
  for (const r of rows) {
    if (r.final || now - r.changed < SETTLED_MS) continue;
    give(r, true);
    r.said = r.shown;
    r.text = "";
  }
  rows = rows.filter((r) => r.el.isConnected || !r.final);
  return out;
}
