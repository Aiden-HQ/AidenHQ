// Finding things on Meet's page. Runs in the page. Order of preference, so that the page's language matters least: stable attributes,
// structure, the icon's name (Meet draws icons as a font whose text is the name, the same in every language), then English words.
// Portions adapted from Vexa (gmeet-chat.ts, Apache-2.0) and OpenClaw (google-meet-page-scripts.ts, MIT); see NOTICE. Changed: reduced
// to the lookups used here.

export const words = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

export const all = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)];
export const buttons = (root?: ParentNode) => all("button, [role=button]", root).filter((b) => !b.hasAttribute("disabled") && b.getAttribute("aria-disabled") !== "true");

/** The names of the icons an element draws. */
const icons = (el: Element) => [...el.querySelectorAll("i")].map((i) => words(i.textContent)).filter((t) => /^[a-z0-9_]+$/.test(t));
export const label = (el: Element) => words(el.getAttribute("aria-label") ?? el.getAttribute("data-tooltip") ?? el.getAttribute("title") ?? el.textContent);

export const byIcon = (names: string[], from = buttons()) => from.find((b) => icons(b).some((i) => names.includes(i)));
export const byLabel = (re: RegExp, from = buttons()) => from.find((b) => re.test(label(b)));
export const hasIcon = (el: Element) => icons(el).length > 0 || el.querySelector("svg, img") !== null;

/** Whether a person could see it. */
export function shown(el: Element): boolean {
  if (el.closest("[hidden], [inert], [aria-hidden=true]")) return false;
  const box = el.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility === "visible";
}

/** The text lines a person sees in it, icons left out. */
export function lines(el: HTMLElement): string[] {
  const drawn = new Set(all("i", el).map((i) => words(i.textContent)));
  return el.innerText.split("\n").map(words).filter((t) => t && !drawn.has(t));
}
