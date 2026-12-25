// Aiden's one seat: signed in by hand once, then one call at a time. Chromium and the sound server run only meanwhile.
import type { z } from "zod";
import { chromium } from "../../../browser/service/src/browser.ts";
import { MEET_URL, type CallState, type ChatReply, type ChatRequest, type JoinRequest, type PressRequest, type Reason, type SayQuery, type SayReply, type Status } from "../../src/contract.ts";
import { saveAccount, savedAccount, session } from "./account.ts";
import { events } from "./events.ts";
import { type Hearing, hearing, type Speech } from "./hear/index.ts";
import { model } from "./hear/model.ts";
import { together } from "./hear/together.ts";
import { type Account, openTab, type Read, type Tab } from "./meet/tab.ts";
import { inOrder } from "./order.ts";
import { faster, type Sound, SOUND_ENV, startSound, wav } from "./sound.ts";

type Why = z.infer<typeof Reason>;
type Chat = z.infer<typeof ChatReply>;
type Said = z.infer<typeof SayReply>;
type Person = Read["lines"][number]["person"];
type Call = {
  id: string; name: string; notice: string; code: string; since: string; captions: boolean; chat: boolean; again: boolean;
  tab?: Tab; sound?: Sound; hearing?: Hearing;
  /** Our own words of what is said, once it is in the call and has said what it is. */
  words?: (s: Speech) => void;
  /** The buttons of the unknown page last reported, until one is pressed. */
  offered?: string[];
  /** It has said aloud what it is, where the chat did not take it. */
  introduced?: boolean;
  /** Why the call must end now; looked at on every round. */
  end?: Why;
};

const SIGN_IN = "https://accounts.google.com/";
/** A sign-in nobody finishes must not keep Aiden out of calls. */
const SIGN_IN_MS = 15 * 60_000;
const ACCOUNT_MS = 15_000;
const LOOK_MS = 500;
const READ_MS = 250;
const OPEN_MS = 90_000;
/** Meet itself gives up on an unanswered request after about ten. */
const KNOCK_MS = 11 * 60_000;
/** Pages flash by on the way into a call: what one says counts once it stays. */
const STAYS_MS = 2_000;
const LOST_MS = 10_000;
/** A page that is none of the known steps is reported once it has stood for this long, a few times a call. */
const UNKNOWN_MS = 5_000;
const REPORTS = 5;
/** How long the words that say what it is may wait for a quiet moment. */
const INTRODUCE_MS = 2 * 60_000;
/** Without captions or its own hearing Aiden is deaf, and without its own tile it knows nobody. */
const DEAF_MS = 20_000;
const MIC_MS = 5_000;
/** A page that has not answered for this long no longer says who is there. */
const UNSURE_MS = 1_500;
/** Everyone else has gone, or never came. */
const ALONE_MS = 5 * 60_000;
/** Once somebody has been there and everybody left. */
const LEFT_MS = 60_000;
const KEPT_ANSWERS = 1_000;

/** Runs `act` once for each key, and answers a repeat with the first outcome. */
function once<T>() {
  const done = new Map<string, Promise<T>>();
  return (key: string, act: () => Promise<T>): Promise<T> => {
    const before = done.get(key);
    if (before) return before;
    const mine = act();
    done.set(key, mine);
    if (done.size > KEPT_ANSWERS) done.delete(done.keys().next().value!);
    return mine;
  };
}

/** One after another. */
function queue() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(act: () => Promise<T>): Promise<T> => {
    const mine = last.then(act);
    last = mine.catch(() => {});
    return mine;
  };
}

/** Whether a chat message is "<name>, leave", and not "<name>, leave a note for Sam". */
function asksToLeave(text: string, name: string): boolean {
  const said = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const called = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return said.startsWith(`${called} `) && /^(please |can you |you can )?leave( (now|please|us|this|the|call|meeting))*$/.test(said.slice(called.length + 1));
}

export function seat() {
  const log = events();
  let state: z.infer<typeof CallState> = "idle";
  let call: Call | null = null;
  let signedIn = session();
  let account = savedAccount();
  let closing: Promise<void> | null = null;
  const chatOnce = once<Chat>();
  const sayOnce = once<Said>();
  const writing = queue();
  const talking = queue();
  // Fetched ahead of the first call, which the captions alone carry until it is here.
  void model();

  // nl.so: without it Chromium has no list of networks under gVisor, so no call connects (../nl.c).
  const browser = chromium(() => {
    if (call) call.end ??= "crashed";
    else void closeSignIn();
  }, { flags: ["--lang=en-US", "--autoplay-policy=no-user-gesture-required"], env: { ...SOUND_ENV, LD_PRELOAD: "/app/calls/service/nl.so" } });

  function to(next: typeof state, reason?: Why): void {
    state = next;
    log.push({ type: "state", state, ...(reason ? { reason } : {}), ...(call ? { call: call.id } : {}) });
  }

  /** Reports a page nobody here knows, once it has stood for a while, and again after each press. */
  function stuck(c: Call, tab: Tab) {
    let since: number | undefined;
    let reports = 0;
    let shown = "";
    return async (unknown: boolean): Promise<void> => {
      if (!unknown) return void (since = undefined);
      since ??= performance.now();
      if (reports >= REPORTS || performance.now() - since < UNKNOWN_MS) return;
      const page = await tab.view().catch(() => undefined);
      if (!page?.buttons.length || (c.offered && JSON.stringify(page) === shown)) return;
      shown = JSON.stringify(page);
      c.offered = page.buttons;
      reports++;
      since = undefined;
      log.push({ type: "stuck", call: c.id, ...page });
    };
  }

  /** Into the call, having said what it is. Answers why not, or nothing once in. */
  async function enter(c: Call, tab: Tab): Promise<Why | undefined> {
    const began = performance.now();
    let waiting: number | undefined;
    let over: { why: Why; at: number } | undefined;
    const report = stuck(c, tab);
    for (;; await Bun.sleep(LOOK_MS)) {
      if (c.end) return c.end;
      const now = performance.now();
      // A page between two addresses cannot be asked.
      const seen = await tab.look().catch(() => ({ at: "outside" as const, over: undefined, unknown: undefined }));
      if (seen.at === "in_call") break;
      if (!seen.over) over = undefined;
      else if (over?.why !== seen.over) over = { why: seen.over, at: now };
      else if (now - over.at > STAYS_MS) return over.why;
      if (seen.at === "waiting" && waiting === undefined) {
        waiting = now;
        to("waiting");
      }
      await report(seen.unknown === true);
      if (waiting === undefined ? now - began > OPEN_MS : now - waiting > KNOCK_MS) return waiting === undefined ? "page_changed" : "not_admitted";
    }
    // Meet can let somebody in muted. Whoever mutes Aiden later is not overruled.
    for (const end = performance.now() + MIC_MS; performance.now() < end && ((await tab.setUp()) || (await tab.heard()) !== "yes"); ) await Bun.sleep(READ_MS);
    let typed = false;
    if (!c.again) {
      const notice = await tab.send(c.notice);
      typed = notice.result === "sent";
      if (!typed) {
        console.error("the notice did not show in the chat, so it is said aloud", notice);
        to("introducing");
        for (const end = performance.now() + INTRODUCE_MS; !c.introduced && !c.end; await Bun.sleep(READ_MS)) if (performance.now() > end) return "unheard";
      }
    }
    if (c.end) return c.end;
    await tab.begin(typed ? c.notice : "", account?.name ?? "");
    c.since = new Date().toISOString();
    to("in_call");
    return undefined;
  }

  /** Follows the call until it is over, and answers why. */
  async function follow(c: Call, tab: Tab): Promise<Why> {
    let known: string | undefined;
    let sure = performance.now();
    const present = (now: Read["present"]["people"], pair = false) => {
      sure = performance.now();
      there = now ?? [];
      two = pair ? (two ?? Date.now()) : undefined;
      const all = JSON.stringify([now, pair]);
      if (all !== known) log.push({ type: "people", call: c.id, people: now, pair });
      known = all;
    };
    const heard = inOrder({ line: (l) => log.push({ type: "caption", call: c.id, ...l }), message: (m) => log.push({ type: "chat", call: c.id, ...m }) });
    let there: Person[] = [];
    let two: number | undefined;
    const lines = together({
      name: c.name, people: () => there, pair: () => two, hearing: { up: () => c.hearing?.up() === true, busy: () => c.hearing?.busy() === true },
      tell: (l) => heard.read([l], []), drop: heard.gone, now: Date.now,
    });
    c.words = lines.words;
    // Beside the loop, which a page that hangs would hold up.
    const doubt = setInterval(() => void (performance.now() - sure > UNSURE_MS && present(null)), READ_MS);
    try {
      return await rounds(c, tab, present, heard, lines);
    } finally {
      delete c.words;
      lines.end();
      heard.end();
      clearInterval(doubt);
    }
  }

  async function rounds(c: Call, tab: Tab, present: (now: Read["present"]["people"], pair?: boolean) => void, heard: ReturnType<typeof inOrder>, lines: ReturnType<typeof together>): Promise<Why> {
    const began = performance.now();
    let captioned = began;
    let deaf = false;
    let lone = false;
    let company = began;
    let met = false;
    let lost: number | undefined;
    for (;; await Bun.sleep(READ_MS)) {
      if (c.end) return c.end;
      const now = performance.now();
      try {
        const seen = await tab.look();
        if (seen.at !== "in_call") {
          lost ??= now;
          if (seen.over && now - lost > STAYS_MS) return seen.over;
          if (now - lost > LOST_MS) return "lost";
          continue;
        }
        const r = await tab.read();
        lost = undefined;
        Object.assign(c, { captions: r.captions, chat: r.chat });
        present(r.present.people, r.present.pair);
        if (r.present.people === null && !lone && now - began > DEAF_MS) {
          lone = true;
          console.error("its own tile was not found, so nobody counts as there");
        }
        if (r.captions || c.hearing?.up()) [captioned, deaf] = [now, false];
        else if (!deaf && now - captioned > DEAF_MS) {
          deaf = true;
          log.push({ type: "deaf", call: c.id });
          console.error("captions are not on and no words are written here, so nothing said is heard; the page's buttons:", (await tab.view()).buttons);
        }
        lines.captions(r.lines);
        heard.read([], r.messages);
        if (r.messages.some((m) => asksToLeave(m.text, c.name))) return "asked_to_leave";
        if (!r.present.alone || r.lines.length || r.messages.length) [company, met] = [now, met || !!(r.present.people?.length || r.lines.length || r.messages.length)];
        else if (now - company > (met ? LEFT_MS : ALONE_MS)) return "ended";
      } catch (e) {
        lost ??= now;
        if (now - lost > LOST_MS) {
          console.error("the call page stopped answering", e);
          return "lost";
        }
      }
    }
  }

  async function attend(c: Call): Promise<void> {
    let why: Why = "crashed";
    try {
      const ear = (c.hearing = hearing(c.name, (s) => c.words?.(s)));
      // Nothing is listened to before it has said what it is.
      c.sound = await startSound(() => void (c.end ??= "crashed"), (frames) => c.words && ear.sound(frames), () => (c.words ? ear.talking() : undefined));
      await browser.start();
      // A profile this Chromium cannot open holds no sign-in it can use.
      if (browser.profile() === "held" || browser.profile() === "damaged") why = "signed_out";
      else {
        if (!account && signedIn !== false) await readAccount();
        // English, where the account does not say otherwise: Meet's words are looked at last, but looked at.
        c.tab = await openTab(`https://meet.google.com/${c.code}?hl=en`);
        why = (await enter(c, c.tab)) ?? (await follow(c, c.tab));
      }
    } catch (e) {
      console.error("the call ended on a failure", e);
      why = c.end ?? "crashed";
    }
    to("leaving");
    c.hearing?.stop();
    c.sound?.stop();
    await c.tab?.leave().catch(() => {});
    c.tab?.close();
    await browser.stop();
    signedIn = why === "signed_out" ? false : session();
    to("idle", why);
    call = null;
  }

  /** Google's own account page, in the running browser: the profile keeps no address or name. */
  async function readAccount(): Promise<void> {
    try {
      const tab = await openTab("https://myaccount.google.com/?hl=en");
      let found: Account | undefined;
      for (const end = performance.now() + ACCOUNT_MS; !found && performance.now() < end; await Bun.sleep(LOOK_MS)) found = await tab.account().catch(() => undefined);
      tab.close();
      saveAccount((account = found));
    } catch (e) {
      console.error("the account's name and address could not be read", e);
    }
  }

  let opened = 0;
  let opening = Promise.resolve();
  /** Quits the sign-in browser cleanly, which keeps its cookies; the address is read after that. */
  function closeSignIn(): Promise<void> {
    if (state !== "signing_in") return Promise.resolve();
    return (closing ??= opening.catch(() => {}).then(browser.stop).then(() => {
      signedIn = session();
      const fresh = session(opened);
      void (fresh ? browser.start().then(readAccount).finally(browser.stop) : Promise.resolve()).catch((e: unknown) => console.error("the browser did not start to read the account", e)).finally(() => {
        closing = null;
        to("idle");
      });
    }));
  }

  /** Closes the sign-in browser once Google has given it a session, which Chromium writes down within 30 s. A check is closed by hand. */
  async function watchSignIn(check: boolean): Promise<void> {
    for (const end = opened + SIGN_IN_MS; state === "signing_in" && !closing; await Bun.sleep(1_000)) if ((!check && session(opened)) || Date.now() > end) await closeSignIn();
  }

  const here = (id: string) => (call?.id === id && state === "in_call" ? call : null);

  return {
    since: log.since,
    /** Whether a viewer's keys and clicks reach the screen: only while the owner signs in. */
    controls: () => state === "signing_in" && !closing,
    status: (): z.infer<typeof Status> => ({
      state, signed_in: signedIn, ...(account ? { address: account.address } : {}),
      ...(call ? { call: { id: call.id, since: call.since, captions: call.captions, chat: call.chat } } : {}),
    }),
    async signIn(url = SIGN_IN): Promise<boolean> {
      if (state !== "idle") return false;
      to("signing_in");
      opened = Date.now();
      opening = browser.start(url).then(async () => {
        if (browser.status() === "up") return;
        // A profile this Chromium cannot open held only the last sign-in, which is about to be replaced.
        browser.erase();
        await browser.start(SIGN_IN);
      });
      void opening.then(() => watchSignIn(url !== SIGN_IN), closeSignIn);
      await opening;
      return true;
    },
    signInDone: closeSignIn,
    /** False when the seat is taken; asking again for the same call is not. */
    join({ id, url, notice, name, again }: z.infer<typeof JoinRequest>): boolean {
      if (call?.id === id) return true;
      if (state !== "idle") return false;
      call = { id, name, notice, code: MEET_URL.exec(url)![1]!, since: new Date().toISOString(), captions: false, chat: false, again: again === true };
      to("joining");
      void attend(call);
      return true;
    },
    /** Presses one of the buttons last reported, once: the page it leads to is looked at anew. */
    async press({ id, button }: z.infer<typeof PressRequest>): Promise<boolean> {
      const c = call;
      if (c?.id !== id || !c.offered?.includes(button)) return false;
      const { offered } = c;
      delete c.offered;
      const pressed = (await c.tab?.press(button).catch(() => false)) ?? false;
      console.log(JSON.stringify({ msg: "a button on an unknown page", pressed, button, of: offered }));
      return pressed;
    },
    leave(id: string): void {
      if (call?.id === id) call.end ??= "left";
    },
    chat: ({ id, key, text }: z.infer<typeof ChatRequest>) =>
      chatOnce(key, () => writing(async () => (await here(id)?.tab?.send(text)) ?? { result: "not_sent", reason: "not_in_call" })),
    say: ({ id, key, on, speed }: z.infer<typeof SayQuery>, body: Uint8Array) =>
      sayOnce(key, () => talking(async () => {
        const c = state === "introducing" && call?.id === id ? call : here(id);
        if (!c?.sound || !c.tab) return { result: "not_started", reason: "not_in_call" };
        const sound = wav(body);
        if (!sound) return { result: "not_started", reason: "bad_audio" };
        // Muted by the host, say: Aiden stays muted. What says who it is counts only when the page shows it was heard.
        const muted = async () => ["no", ...(state === "introducing" ? ["unknown"] : [])].includes((await c.tab?.heard()) ?? "unknown");
        if (await muted()) return { result: "not_started", reason: "muted" };
        const said = await c.sound.say(await faster(sound, speed), on !== undefined);
        if (state !== "introducing") return said;
        if (await muted()) return { result: "not_started", reason: "muted" };
        if (said.result === "spoken") c.introduced = true;
        return said;
      })),
    stop: () => browser.stop(),
  };
}
