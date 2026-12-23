// Meet's in-call chat: reading it and writing to it. Runs in the page; the panel must be open for messages to be there at all.
// Portions adapted from Vexa (gmeet-chat.ts, Apache-2.0); see NOTICE. Changed: reads on each poll, tells a chat the host turned off
// from a page it does not know, starts reading after Aiden's notice, and never repeats what Aiden itself sent.
import { all, buttons, byIcon, byLabel, hasIcon, label, says, shown, words } from "./dom.ts";
import { own, personOf, type Who } from "./people.ts";

const MESSAGE = "[data-message-id]";
const REOPEN_MS = 10_000;
const SHOWN_WITHIN_MS = 8_000;
const COMPOSER_WITHIN_MS = 10_000;
/** Meet draws a message before it says that nobody got it. */
const REFUSED_WITHIN_MS = 1_500;
/** How long the messages of before may take to load in a call Aiden comes back to. */
const HISTORY_MS = 5_000;
/** How long a line under no name that equals one Aiden sent is taken for Aiden's own: Meet can draw one twice. */
const ECHO_MS = 120_000;
/** Compared in lower case, in the languages Vexa lists. */
const SEND = ["send", "verzend", "stuur", "senden", "nachricht", "envoyer", "enviar", "отправ", "invia"];

export type Message = { message: string; person: Who; text: string };
export type Sent = { result: "sent" | "not_sent" | "unknown"; reason?: "chat_off" | "refused" | "too_long" | "page_changed" | "not_shown" };

const seen = new Set<string>();
const sent = new Map<string, number>();
let opened = -REOPEN_MS;
/** One message has stood without a refusal. */
let delivers = false;
/** What was written before Aiden said what it is: everything down to its notice, or with none in the chat all there is until then. */
let notice: string | undefined;
let from = 0;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(ms: number, find: () => T | undefined): Promise<T | undefined> {
  for (const end = performance.now() + ms; ; await sleep(100)) {
    const found = find();
    if (found !== undefined || performance.now() > end) return found;
  }
}

/** Meet numbers its side panels; chat is 2. A disabled one still counts: the host turned chat off. */
const toggle = () => {
  const every = all("button, [role=button]");
  return every.find((b) => b.getAttribute("data-panel-id") === "2") ?? byIcon(["chat", "chat_bubble", "chat_bubble_outline", "forum"], every) ?? byLabel(/^chat\b/i, every);
};
const isOpen = () => toggle()?.getAttribute("aria-pressed") === "true";

const messages = () => all(MESSAGE).filter((m) => !m.parentElement?.closest(MESSAGE));
const idOf = (m: Element) => m.getAttribute("data-message-id") ?? "";
const textOf = (m: HTMLElement) => words((m.querySelector<HTMLElement>("[jsname=dTKtvb]") ?? m).innerText);

/** The box to type in: the text field beside the messages, else the page's only one while the panel is open. */
function composer(): HTMLElement | undefined {
  const fields = all('textarea, [contenteditable=true]').filter((f) => shown(f) && !f.hasAttribute("disabled") && !f.closest('[class*="recaptcha" i], [id*="recaptcha" i], [name*="recaptcha" i]'));
  const list = messages()[0];
  for (let up = list?.parentElement; up; up = up.parentElement) {
    const beside = fields.find((f) => up.contains(f));
    if (beside) return beside;
  }
  return fields.length === 1 && isOpen() ? fields[0] : fields.find((f) => SEND.some((w) => label(f).toLowerCase().includes(w)));
}

/** Opens the panel when it is closed. Answers whether there is somewhere to type. */
export function chatOpen(): boolean {
  if (composer()) return true;
  const t = toggle();
  if (t && !isOpen() && performance.now() - opened >= REOPEN_MS) {
    opened = performance.now();
    t.click();
  }
  return false;
}

/** The send button of the box's own row; a row of several that say nothing gives none, and Enter sends. */
function sendButton(box: HTMLElement): HTMLElement | undefined {
  for (let up = box.parentElement, i = 0; up && i < 5; up = up.parentElement, i++) {
    const row = all("button, [role=button]", up);
    if (row.length) return byIcon(["send"], row) ?? row.find((b) => SEND.some((w) => label(b).toLowerCase().includes(w))) ?? (row.length === 1 && hasIcon(row[0]!) ? row[0] : undefined);
  }
  return undefined;
}

const written = (box: HTMLElement) => words(box instanceof HTMLTextAreaElement ? box.value : box.innerText);
function write(box: HTMLElement, text: string): void {
  box.focus();
  document.execCommand("selectAll");
  // The one edit both kinds of field take as typing, so the page's own code sees it.
  document.execCommand(text ? "insertText" : "delete", false, text);
}

/** How many messages Meet offers to send again, having delivered them to nobody. That offer stays with a message for the rest of the call. */
const refusals = () => buttons().filter((b) => /^resend$/i.test(label(b))).length;
const undelivered = () => says(/message (wasn.?t|was not) delivered/i, MESSAGE);

/** Writes to everyone in the call. "sent" only once the line shows in the list. */
export async function send(text: string): Promise<Sent> {
  const box = await until(COMPOSER_WITHIN_MS, () => (chatOpen() ? composer() : undefined));
  if (!box) return { result: "not_sent", reason: toggle() ? "chat_off" : "page_changed" };
  const line = words(text);
  const before = new Set(messages().map(idOf));
  const [offers, told] = [refusals(), undelivered()];
  const refused = () => refusals() > offers || (!told && undelivered());
  write(box, text);
  if (written(box) !== line) {
    const cut = line.startsWith(written(box)) && written(box) !== "";
    write(box, "");
    return { result: "not_sent", reason: cut ? "too_long" : "page_changed" };
  }
  sent.set(line, performance.now());
  const button = sendButton(box);
  if (button && (await until(2_000, () => buttons(button.parentElement ?? document).includes(button) || undefined))) button.click();
  else box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
  const drawn = () => messages().find((m) => textOf(m) === line && !before.has(idOf(m)) && isOwn(m));
  const mine = await until(SHOWN_WITHIN_MS, () => (refused() ? null : drawn()));
  if (mine === null || (!delivers && (await until(REFUSED_WITHIN_MS, () => refused() || undefined)))) return { result: "not_sent", reason: "refused" };
  if (!mine) return { result: "unknown", reason: "not_shown" };
  delivers = true;
  seen.add(idOf(mine));
  return { result: "sent" };
}

/** From here on messages are read, except those written before Aiden said what it is (`text`, or "" when not in the chat): they stay private. */
export function beginChat(text: string): void {
  notice = messages().findLast((m) => text !== "" && textOf(m) === words(text))?.getAttribute("data-message-id") ?? undefined;
  from = notice === undefined ? performance.now() + HISTORY_MS : 0;
  chatOpen();
}

/** The name over a run of messages: the nearest text above the first message of the smallest block that has one. */
function sender(m: HTMLElement): { name: string; block: Element } {
  for (let up = m.parentElement, i = 0; up && i < 5 && !up.matches("[aria-live], [role=list]"); up = up.parentElement, i++) {
    const first = up.querySelector(MESSAGE);
    const walker = document.createTreeWalker(up, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t && !first?.contains(t); t = walker.nextNode()) {
      const said = words(t.textContent);
      if (said && !t.parentElement?.closest("i, button") && !/^\d{1,2}[:.]\d\d/.test(said)) return { name: said.slice(0, 200), block: up };
    }
  }
  return { name: "", block: m };
}

/** Meet heads Aiden's own messages with no name, or with what it calls you. */
function isOwn(m: HTMLElement): boolean {
  const { name, block } = sender(m);
  return name === "" || own(block, name);
}

/** New messages from other people. */
export function newMessages(): Message[] {
  const out: Message[] = [];
  const list = messages();
  const before = performance.now() < from ? list.length : list.findIndex((m) => idOf(m) === notice) + 1;
  for (const m of list.slice(0, before)) seen.add(idOf(m));
  for (const m of list) {
    const id = idOf(m);
    const text = textOf(m);
    // One with no words yet is still being drawn.
    if (seen.has(id) || !text) continue;
    seen.add(id);
    const { name, block } = sender(m);
    if (own(block, name) || (name === "" && performance.now() - (sent.get(text) ?? -ECHO_MS) < ECHO_MS)) continue;
    out.push({ message: id.slice(0, 300), person: personOf(block, name), text: text.slice(0, 5_000) });
  }
  return out;
}
