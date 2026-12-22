// Typing into the remote screen from the browser's own input. `inputChanges` is adapted from Rakazo's mobile-keyboard.js
// (https://github.com/elie222/rakazo, Apache-2.0; see NOTICE).

/** The keysyms of the keys that type no character. */
export const KEYS: Record<string, number> = {
  Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b, Delete: 0xffff,
  Home: 0xff50, ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54, End: 0xff57,
};
export const CONTROL = 0xffe3;
/** Control, Alt, Meta and Super on the left: released before typing, so a held paste shortcut doesn't ride along. */
export const MODIFIERS = [CONTROL, 0xffe9, 0xffe7, 0xffeb];

export const keysym = (char: string) => {
  if (char === "\n") return KEYS.Enter!;
  if (char === "\t") return KEYS.Tab!;
  const point = char.codePointAt(0)!;
  return point < 0x100 ? point : 0x01000000 | point;
};

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The remote key changes an input event stands for (autocorrect and IME replace text): Backspaces counted in code points,
 * then the text typed, never starting with half of a surrogate pair. The remote cursor is at the end of what was typed,
 * wherever the input's own went: everything after the first change is taken back and typed again.
 */
export function inputChanges(before: string, after: string): { backspaces: number; text: string } {
  let prefix = 0;
  while (prefix < Math.min(before.length, after.length) && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1;
  // A change that starts between the halves of a pair keeps the whole pair in the change.
  if (prefix > 0 && isHigh(before.charCodeAt(prefix - 1)) && (isLow(before.charCodeAt(prefix)) || isLow(after.charCodeAt(prefix)))) prefix -= 1;
  return { backspaces: Array.from(before.slice(prefix)).length, text: after.slice(prefix) };
}
