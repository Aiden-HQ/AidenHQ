// Getting into a call and out of it: what the page shows now, and the one next step. Runs in the page.
// Portions adapted from OpenClaw (google-meet-page-scripts.ts, MIT); see NOTICE. Changed: signed-in accounts only, one step for each
// look, and the wording that means refused, declined, removed or ended told apart.
import { all, buttons, byIcon, byLabel, hasIcon, label, lines, says, shown, words } from "./dom.ts";
import { REGION } from "./captions.ts";
import type { Reason } from "../../../src/contract.ts";
import type { z } from "zod";

export type Over = Extract<z.infer<typeof Reason>, "refused" | "not_admitted" | "bot_check" | "signed_out" | "removed" | "ended">;
/** `unknown`: Meet shows something on the way in that is none of the steps here. */
export type Look = { at: "in_call" | "waiting" | "outside"; over?: Over; unknown?: true };

const BOT = /unusual traffic|not a robot/i;
/** Only looked for outside a call, where nobody else's words are on the page. */
const OVER: [RegExp, Over][] = [
  [/you can.?t join this (video )?(call|meeting)|check your meeting code|invalid video call name|meeting not found/i, "refused"],
  [/denied your request|request to join was (denied|declined)|weren.?t allowed to join|no one responded to your request/i, "not_admitted"],
  [/removed (you )?from the (meeting|call)/i, "removed"],
  [/(call|meeting) (has )?ended|you.?(ve)? left the (meeting|call)/i, "ended"],
  [/verify it.?s you|please sign in again/i, "signed_out"],
];
/** Meet says so over a call that is still drawn, where anybody's words may be. */
const OFFLINE = /lost your network connection|trying to reconnect/i;
const SAID = `${REGION}, [data-message-id], [data-participant-id]`;
const WAITING = /asking to (be let in|join)|lets? you in|waiting for the host|brings you into the call/i;
/** Meet may add to it: "Join now without camera". */
const JOIN = /^(join now|ask to join|join anyway|switch here)\b/i;
const joins = (b: HTMLElement) => JOIN.test(words(b.innerText)) || JOIN.test(label(b));
/** Notes that stand in the way before a call. */
const DISMISS = /^(got it|dismiss|use microphone( and camera)?|continue without (a )?camera)$/i;

const leaveButton = () => byIcon(["call_end"]) ?? byLabel(/^leave (call|meeting)$/i);

const mic = () => byIcon(["mic", "mic_off", "mic_none"]) ?? byLabel(/^turn (on|off) microphone/i);
const camera = () => byIcon(["videocam", "videocam_off"]) ?? byLabel(/^turn (on|off) camera/i);
const off = (b: HTMLElement) => (b.getAttribute("data-is-muted") ?? String(/^turn on /i.test(label(b)))) === "true";
/** Whether the call can hear Aiden: someone may have muted it, and it does not unmute itself. */
export const heard = (): "yes" | "no" | "unknown" => {
  const b = mic();
  return b === undefined ? "unknown" : off(b) ? "no" : "yes";
};

/** Microphone on, so that speech needs no click, and camera off. Answers whether it had to change one. */
export function setUp(): boolean {
  const [m, c] = [mic(), camera()];
  if (m && off(m)) m.click();
  else if (c && !off(c)) c.click();
  else return false;
  return true;
}

let entered = false;
let changes = 0;
let clicks = 0;
let clicked = 0;
let last: HTMLElement | undefined;
const dismissed = new WeakSet<Element>();

const inDialog = (b: Element) => b.closest("[role=dialog], [role=alertdialog]") !== null;
/** A notice about the call ("Gemini is taking notes") asks once more, over the page, after Join was pressed. */
const noticed = () => all("[role=dialog] button[data-mdc-dialog-action=ok]").find((b) => shown(b) && (joins(b) || (!entered && clicks > 0)));

/** The button that joins: by its words, or in another language the only one with words, no icon and no label. */
function joinButton(): HTMLElement | undefined {
  const seen = buttons().filter(shown);
  const named = seen.filter(joins);
  const plain = seen.filter((b) => !b.hasAttribute("aria-label") && !hasIcon(b) && words(b.innerText).length > 1 && words(b.innerText).length <= 48);
  return noticed() ?? named.find(inDialog) ?? named[0] ?? (plain.length === 1 && camera() ? plain[0] : undefined);
}

let shownAs = "";
/** Aiden's name as Meet's page before joining shows it, under "Camera is off". Its tile bears the same, and no other sign that it is its own. */
export const nameBefore = () => shownAs;
function readName(): void {
  const page = lines(document.body);
  const at = page.findIndex((l) => /^camera is off\b/i.test(l));
  shownAs = (at < 0 ? undefined : page[at + 1]) ?? shownAs;
}

/** What the page shows, with nothing pressed. */
function where(): Look {
  const text = document.body?.innerText ?? "";
  const captcha = all("iframe[src*=recaptcha][src*=bframe]").some(shown);
  if (location.hostname !== "meet.google.com") {
    if (captcha || BOT.test(text)) return { at: "outside", over: "bot_check" };
    return { at: "outside", ...(location.hostname === "accounts.google.com" ? { over: "signed_out" as const } : {}) };
  }
  const waiting = WAITING.test(text);
  // The waiting room can show the call's buttons too; once in, its words may be anybody's.
  entered ||= !waiting && document.querySelector("[data-participant-id]") !== null && !noticed();
  if (entered && leaveButton()) return { at: says(OFFLINE, SAID) ? "outside" : "in_call" };
  const over = captcha || BOT.test(text) ? "bot_check" : OVER.find(([re]) => re.test(text))?.[1];
  if (over) return { at: "outside", over };
  if (!/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(location.pathname)) return { at: "outside", over: "refused" };
  // Meet asks only a guest for a name, and Aiden never joins as one.
  if (all("input[type=text]").some(shown)) return { at: "outside", over: "signed_out" };
  return waiting ? { at: "waiting" } : { at: "outside", ...(entered ? {} : { unknown: true as const }) };
}

/** Where Aiden is, after the one next step on the way in. */
export function look(): Look {
  const at = where();
  if (!at.unknown) return at;
  const now = performance.now();
  const join = joinButton();
  if (join && clicks < 5) {
    readName();
    if (join === last && now - clicked < 3_000) return { at: "outside" };
    if (changes < 4 && !inDialog(join) && setUp()) changes++;
    else {
      clicks++;
      clicked = now;
      last = join;
      join.click();
    }
    return { at: "outside" };
  }
  const note = buttons().find((b) => shown(b) && DISMISS.test(label(b)) && !dismissed.has(b));
  if (note) {
    dismissed.add(note);
    note.click();
    return { at: "outside" };
  }
  return { at: clicks > 0 && now - clicked > 5_000 ? "waiting" : "outside", unknown: true };
}

/** What a person would see to press on a page this file does not know. */
const pressable = () => buttons().filter((b) => shown(b) && label(b) && ![leaveButton(), mic(), camera()].includes(b));
const named = (b: Element) => label(b).slice(0, 80);
export const view = () => ({ text: (document.body?.innerText ?? "").slice(0, 3_000), buttons: [...new Set(pressable().map(named))].slice(0, 40) });
/** Presses the one of them so named, unless the page has become one that nothing is pressed on. */
export function press(button: string): boolean {
  const found = where().unknown && pressable().find((b) => named(b) === button);
  if (!found) return false;
  found.click();
  return true;
}

/** Presses Leave and says yes to Meet's question about it. */
export async function leave(): Promise<void> {
  leaveButton()?.click();
  for (let i = 0; i < 20 && leaveButton(); i++) {
    await new Promise((r) => setTimeout(r, 100));
    all("[role=dialog], [role=alertdialog]").flatMap((d) => buttons(d)).find((b) => /^(just )?leave/i.test(label(b)))?.click();
  }
}
