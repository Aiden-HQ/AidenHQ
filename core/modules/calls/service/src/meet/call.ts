// Getting into a call and out of it: what the page shows now, and the one next step. Runs in the page.
// Portions adapted from OpenClaw (google-meet-page-scripts.ts, MIT); see NOTICE. Changed: signed-in accounts only, one step for each
// look, and the wording that means refused, declined, removed or ended told apart.
import { all, buttons, byIcon, byLabel, hasIcon, label, shown, words } from "./dom.ts";
import type { Reason } from "../../../src/contract.ts";
import type { z } from "zod";

export type Over = Extract<z.infer<typeof Reason>, "refused" | "not_admitted" | "bot_check" | "signed_out" | "removed" | "ended">;
export type Look = { at: "in_call" | "waiting" | "outside"; over?: Over };

const BOT = /unusual traffic|not a robot/i;
/** Only looked for outside a call, where nobody else's words are on the page. */
const OVER: [RegExp, Over][] = [
  [/you can.?t join this (video )?(call|meeting)|check your meeting code|invalid video call name|meeting not found/i, "refused"],
  [/denied your request|request to join was (denied|declined)|weren.?t allowed to join|no one responded to your request/i, "not_admitted"],
  [/removed (you )?from the (meeting|call)/i, "removed"],
  [/(call|meeting) (has )?ended|you.?(ve)? left the (meeting|call)/i, "ended"],
];
const WAITING = /asking to (be let in|join)|lets? you in|waiting for the host|brings you into the call/i;
const JOIN = /^(join now|ask to join|join anyway|switch here)$/i;
/** Notes that stand in the way before a call. */
const DISMISS = /^(got it|dismiss|use microphone( and camera)?|continue without (a )?camera)$/i;

const leaveButton = () => byIcon(["call_end"]) ?? byLabel(/^leave (call|meeting)$/i);

const mic = () => byIcon(["mic", "mic_off", "mic_none"]) ?? byLabel(/^turn (on|off) microphone/i);
const camera = () => byIcon(["videocam", "videocam_off"]) ?? byLabel(/^turn (on|off) camera/i);
const off = (b: HTMLElement) => (b.getAttribute("data-is-muted") ?? String(/^turn on /i.test(label(b)))) === "true";
/** Whether the call cannot hear Aiden: someone muted it, and it does not unmute itself. */
export const muted = () => {
  const b = mic();
  return b !== undefined && off(b);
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

/** The button that joins: by its words, or in another language the only one with words, no icon and no label. */
function joinButton(): HTMLElement | undefined {
  const seen = buttons().filter(shown);
  const named = seen.filter((b) => JOIN.test(words(b.innerText)));
  const plain = seen.filter((b) => !b.hasAttribute("aria-label") && !hasIcon(b) && words(b.innerText).length > 1 && words(b.innerText).length <= 48);
  // A notice ("Gemini is taking notes") has a join button of its own, in front of the page's.
  return named.find((b) => b.closest("[role=dialog], [role=alertdialog]")) ?? named[0] ?? (plain.length === 1 && camera() ? plain[0] : undefined);
}

export function look(): Look {
  const text = document.body?.innerText ?? "";
  const captcha = all("iframe[src*=recaptcha][src*=bframe]").some(shown);
  if (location.hostname !== "meet.google.com") {
    if (captcha || BOT.test(text)) return { at: "outside", over: "bot_check" };
    return { at: "outside", ...(location.hostname === "accounts.google.com" ? { over: "signed_out" as const } : {}) };
  }
  // The waiting room can show the call's buttons too; once in, its words may be anybody's.
  entered ||= !WAITING.test(text) && document.querySelector("[data-participant-id]") !== null;
  if (entered && leaveButton()) return { at: "in_call" };
  const over = captcha || BOT.test(text) ? "bot_check" : OVER.find(([re]) => re.test(text))?.[1];
  if (over) return { at: "outside", over };
  if (!/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(location.pathname)) return { at: "outside", over: "refused" };
  // Meet asks only a guest for a name, and Aiden never joins as one.
  if (all("input[type=text]").some(shown)) return { at: "outside", over: "signed_out" };

  const now = performance.now();
  const join = joinButton();
  if (!join) {
    byLabel(DISMISS, buttons().filter(shown))?.click();
    return { at: WAITING.test(text) || (clicks > 0 && now - clicked > 5_000) ? "waiting" : "outside" };
  }
  if (now - clicked > 3_000 && clicks < 3) {
    if (changes < 4 && setUp()) changes++;
    else {
      clicks++;
      clicked = now;
      join.click();
    }
  }
  return { at: "outside" };
}

/** Presses Leave and says yes to Meet's question about it. */
export async function leave(): Promise<void> {
  leaveButton()?.click();
  for (let i = 0; i < 20 && leaveButton(); i++) {
    await new Promise((r) => setTimeout(r, 100));
    all("[role=dialog], [role=alertdialog]").flatMap((d) => buttons(d)).find((b) => /^(just )?leave/i.test(label(b)))?.click();
  }
}
