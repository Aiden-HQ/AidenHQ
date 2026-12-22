// The remote screen (noVNC over the kernel's socket) and how the owner types into it: the screen's own keyboard with a
// mouse and keys, and on a touch device a hidden input that raises the on-screen keyboard. Without control it only shows.
import type NoVncClient from "@novnc/novnc";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Dialog } from "../../ui";
import { screenUrl } from "./data";
import { CONTROL, inputChanges, keysym, KEYS, MODIFIERS } from "./typing";

// What the hidden input starts with, so there is always something for a Backspace to delete; the space keeps the first word
// typed a word of its own to the keyboard. What is typed stays after it: autocorrect needs the word it replaces.
const HELD = `${"_".repeat(98)} `;
const HELD_MAX = 300;
const touch = () => navigator.maxTouchPoints > 0;
const narrow = () => matchMedia("(max-width: 700px)").matches;

/** noVNC clips from the top left and has no call to move there: a page's content is centred, so actual size starts in the
 * middle. The one internal of noVNC used (pinned in package.json); without it the view just starts at the left. */
function centre(client: NoVncClient, width: number) {
  // as: noVNC's types declare no such member; the call is optional, so a release without it changes nothing else.
  const display = (client as unknown as { _display?: { width: number; viewportChangePos(dx: number, dy: number): void } })._display;
  display?.viewportChangePos(-display.width, 0);
  display?.viewportChangePos(Math.max(0, (display.width - width) / 2), 0);
}

type Link = "connecting" | "connected" | "reconnecting";

/** The noVNC client on `holder`, connected again (with growing waits) whenever it drops. */
function useRfb(holder: React.RefObject<HTMLDivElement | null>, viewer: string) {
  const rfb = useRef<NoVncClient | null>(null);
  const [link, setLink] = useState<Link>("connecting");
  useEffect(() => {
    let over = false;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dial = () => {};
    void import("@novnc/novnc").then(({ default: RFB }) => {
      dial = () => {
        clearTimeout(timer);
        if (over || !holder.current) return;
        const client = new RFB(holder.current, screenUrl(viewer));
        client.background = "transparent";
        rfb.current = client;
        client.addEventListener("connect", () => ((tries = 0), setLink("connected")));
        client.addEventListener("disconnect", () => {
          if (over || rfb.current !== client) return;
          rfb.current = null;
          setLink("reconnecting");
          // A hidden tab waits until it is looked at: the relay closes the oldest socket past its cap, and tabs that all
          // came back at once would close each other forever.
          timer = setTimeout(() => document.visibilityState === "visible" && dial(), Math.min(10_000, 500 * 2 ** tries++));
        });
        setLink((l) => (l === "connecting" ? l : "reconnecting"));
      };
      dial();
    });
    // Coming back to the tab (after reading a code elsewhere) doesn't wait out the delay.
    const back = () => document.visibilityState === "visible" && !rfb.current && dial();
    document.addEventListener("visibilitychange", back);
    return () => {
      over = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
      const client = rfb.current;
      rfb.current = null;
      client?.disconnect();
    };
  }, [holder, viewer]);
  return { rfb, link };
}

export function Screen({ viewer, driving }: { viewer: string; driving: boolean }) {
  const holder = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const typed = useRef(HELD);
  const composing = useRef(false);
  const { rfb, link } = useRfb(holder, viewer);
  // Actual size keeps text readable on a narrow screen while driving; otherwise the whole screen fits.
  const [size, setSize] = useState<"fit" | "actual" | null>(null);
  const actual = (size ?? (driving && narrow() ? "actual" : "fit")) === "actual";
  const [paste, setPaste] = useState<string | null>(null);

  useEffect(() => {
    const c = rfb.current;
    if (!c) return;
    c.viewOnly = !driving;
    c.scaleViewport = !actual;
    // Actual size: dragging pans while driving; without control the box scrolls as any page does.
    c.clipViewport = actual && driving;
    c.dragViewport = actual && driving;
    if (actual && driving && link === "connected") centre(c, holder.current?.clientWidth ?? 0);
  }, [rfb, link, driving, actual]);

  const press = useCallback((sym: number, down?: boolean) => rfb.current?.sendKey(sym, "", down), [rfb]);
  const type = useCallback(
    (text: string) => {
      for (const sym of MODIFIERS) press(sym, false);
      for (const char of text.replace(/\r\n?/g, "\n").replace(/\n+$/, "")) press(keysym(char));
    },
    [press],
  );

  // The paste shortcut: noVNC must not send it on (the remote clipboard is not this one), so the browser's own paste
  // happens and the text is typed.
  useEffect(() => {
    const box = holder.current;
    if (!box || !driving) return;
    const shortcut = (e: KeyboardEvent) => (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v" && e.stopPropagation();
    const pasted = (e: ClipboardEvent) => {
      const text = e.clipboardData?.getData("text/plain");
      if (!text || !(box.contains(document.activeElement) || document.activeElement === input.current)) return;
      e.preventDefault();
      type(text);
    };
    box.addEventListener("keydown", shortcut, true);
    document.addEventListener("paste", pasted);
    return () => {
      box.removeEventListener("keydown", shortcut, true);
      document.removeEventListener("paste", pasted);
    };
  }, [driving, type]);

  const reset = (tail = "") => {
    const el = input.current;
    if (!el) return;
    el.value = typed.current = HELD + tail;
    el.setSelectionRange(el.value.length, el.value.length);
  };
  const flush = () => {
    const el = input.current;
    if (!el) return;
    const change = inputChanges(typed.current, el.value);
    typed.current = el.value;
    for (let i = 0; i < change.backspaces; i++) press(KEYS.Backspace!);
    for (const char of change.text) press(keysym(char));
    // Refilled only when it runs low or long (and never during a composition, which that would cancel).
    if (composing.current) return;
    if (el.value.length < HELD.length / 2) reset();
    else if (el.value.length > HELD_MAX) reset(el.value.slice(-40));
  };
  const keyDown = (e: React.KeyboardEvent) => {
    // A Backspace is left to the input, so what it holds stays what was typed.
    if (composing.current || e.key === "Backspace") return;
    const sym = KEYS[e.key];
    const shortcut = (e.ctrlKey || e.metaKey) && e.key.length === 1 && e.key.toLowerCase() !== "v";
    if (sym === undefined && !shortcut) return;
    e.preventDefault();
    // The cursor moved on: what was typed is no context for what comes next.
    reset();
    if (sym !== undefined) return void press(sym);
    press(CONTROL, true);
    press(keysym(e.key.toLowerCase()));
    press(CONTROL, false);
  };
  const pointerDown = (e: React.PointerEvent) => {
    // A mouse click gives the screen the keyboard; a tap leaves focus on the hidden input, or the on-screen keyboard closes.
    // By the pointer, not the device: a laptop with a touchscreen has both.
    if (rfb.current) rfb.current.focusOnClick = driving && e.pointerType === "mouse";
    if (!composing.current) reset();
  };
  const pasteButton = async () => {
    // A plain-http address has no clipboard API, and a browser may refuse it: then the text is pasted into a field.
    const text = await navigator.clipboard?.readText().catch(() => "");
    if (text) type(text);
    else setPaste("");
  };

  return (
    <section className="bs" aria-label="Browser screen">
      <div className="bs-bar">
        {driving && touch() && <Button onClick={() => input.current?.focus()}>Keyboard</Button>}
        {driving && <Button onClick={() => void pasteButton()}>Paste</Button>}
        <Button onClick={() => setSize(actual ? "fit" : "actual")}>{actual ? "Fit to window" : "Actual size"}</Button>
        {driving && actual && touch() && <span className="bs-hint">Drag to move around. Two fingers scroll.</span>}
      </div>
      <div className={`bs-frame${actual ? " actual" : ""}`}>
        <div ref={holder} className={`bs-screen${actual ? " actual" : ""}`} onPointerDownCapture={pointerDown} />
        {link !== "connected" && <p className="bs-wait" role="status">{link === "connecting" ? "Connecting to the screen…" : "Reconnecting…"}</p>}
        {driving && (
          <textarea
            ref={input}
            className="bs-input"
            aria-label="Type into the browser"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            onFocus={() => reset()}
            onInput={flush}
            onKeyDown={keyDown}
            onCompositionStart={() => (composing.current = true)}
            onCompositionEnd={() => ((composing.current = false), flush())}
          />
        )}
      </div>
      <Dialog
        open={paste !== null}
        onClose={() => setPaste(null)}
        title="Paste into the browser"
        actions={
          <>
            <Button variant="quiet" onClick={() => setPaste(null)}>Cancel</Button>
            <Button variant="primary" disabled={!paste} onClick={() => (type(paste ?? ""), setPaste(null))}>Type it in</Button>
          </>
        }
      >
        <input className="bs-paste" type="password" aria-label="Text to type into the browser" autoFocus autoComplete="off" value={paste ?? ""} onChange={(e) => setPaste(e.target.value)} />
        <p>It is typed where the cursor is in the browser.</p>
      </Dialog>
    </section>
  );
}
