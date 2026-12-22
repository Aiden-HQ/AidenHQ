// The one player of read-aloud: a second Listen stops the first. One audio element, started inside the tap (phones only
// let a tap start sound), then fed the reply piece by piece.
import { speechApi } from "./kernel-speech";
import { pieces } from "./speakable";

const SAY_PIECE = 1500;
export type Reading = { id: string; playing: boolean } | null;

let now: Reading = null;
let run = 0;
let audio: HTMLAudioElement | null = null;
let url = "";
const listeners = new Set<() => void>();
const set = (next: Reading) => ((now = next), listeners.forEach((l) => l()));

export const reading = {
  subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
  get: () => now,
};

/** A blink of silence as a WAV file, which the tap can start at once. */
function silence(): Blob {
  const b = new DataView(new ArrayBuffer(46));
  const text = (at: number, s: string) => [...s].forEach((c, i) => b.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  b.setUint32(4, 38, true);
  text(8, "WAVEfmt ");
  b.setUint32(16, 16, true);
  b.setUint16(20, 1, true);
  b.setUint16(22, 1, true);
  b.setUint32(24, 8000, true);
  b.setUint32(28, 16000, true);
  b.setUint16(32, 2, true);
  b.setUint16(34, 16, true);
  text(36, "data");
  b.setUint32(40, 2, true);
  return new Blob([b.buffer], { type: "audio/wav" });
}

function load(el: HTMLAudioElement, clip: Blob): Promise<void> {
  if (url) URL.revokeObjectURL(url);
  url = URL.createObjectURL(clip);
  el.src = url;
  return el.play();
}

export function stopReading(id?: string) {
  if (id !== undefined && now?.id !== id) return;
  run++;
  audio?.pause();
  set(null);
}

/** Reads `text` aloud as `id`; rejects with why when it can't. Call it from the tap itself. */
export async function readAloud(id: string, text: string): Promise<void> {
  stopReading();
  const mine = run;
  const el = (audio ??= new Audio());
  set({ id, playing: false });
  load(el, silence()).catch(() => undefined);
  const fetched = async (piece: string) => {
    const got = await speechApi.say(piece);
    return new Blob([Uint8Array.from(atob(got.audio), (c) => c.charCodeAt(0))], { type: got.mime });
  };
  try {
    const all = pieces(text, SAY_PIECE);
    let next = all[0] ? fetched(all[0]) : undefined;
    for (let i = 0; next; i++) {
      const clip = await next;
      if (mine !== run) return;
      const ended = new Promise<void>((done, failed) => {
        el.onended = () => done();
        el.onerror = () => failed(new Error("This browser couldn't play the audio."));
      });
      await load(el, clip);
      set({ id, playing: true });
      // The next piece is fetched while this one plays; a failure is reported when its turn comes.
      next = all[i + 1] ? fetched(all[i + 1]!) : undefined;
      next?.catch(() => undefined);
      await ended;
      if (mine !== run) return;
    }
    set(null);
  } catch (e) {
    if (mine !== run) return;
    set(null);
    throw e;
  }
}
