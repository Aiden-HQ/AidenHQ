// The call's sound written down here, inside the container: nothing of it is kept, written to disk or sent anywhere.
import { spawn } from "bun";
import { z } from "zod";
import { model } from "./model.ts";

const Heard = z.union([
  z.strictObject({ ready: z.literal(true) }),
  /** Somebody began or stopped talking. */
  z.strictObject({ speaking: z.boolean() }),
  /** A stretch of speech ended, in this computer's time; its words follow. */
  z.strictObject({ from: z.number(), to: z.number(), text: z.string().optional(), took: z.number().optional() }),
]);
export type Heard = z.infer<typeof Heard>;
export type Speech = { from: number; to: number; text: string };

/** Words that take longer than this come too late: what the captions had of them was told by then. */
export const LATE_MS = 4_000;
/** A program that ended is started again, this often in one call. */
const STARTS = 5;
const START_AGAIN_MS = 2_000;

export type Hearing = ReturnType<typeof hearing>;

/** Starts once the model is here. `words` gets each stretch. */
export function hearing(name: string, words: (s: Speech) => void) {
  let ear: ReturnType<typeof start> | undefined;
  let ready = false;
  /** Its last words came late: the captions carry the call until some come in time again. */
  let behind = false;
  let speaking = false;
  let writing = 0;
  let stopped = false;

  function start(dir: string) {
    return spawn(["bun", new URL("./words.ts", import.meta.url).pathname, dir, name], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  }
  function took(h: Heard): void {
    if ("ready" in h) ready = true;
    else if ("speaking" in h) speaking = h.speaking;
    else if (h.text === undefined) writing++;
    else {
      writing--;
      const late = Date.now() - h.to > LATE_MS;
      if (late !== behind) console.error(late ? "the speech model is behind, so for now only the call's captions are heard" : "the speech model has caught up");
      behind = late;
      if (!late && /[\p{L}\p{N}]/u.test(h.text)) words({ from: h.from, to: h.to, text: h.text });
    }
  }
  void (async () => {
    const dir = await model();
    for (let n = 0; dir && !stopped && n < STARTS; n++) {
      ear = start(dir);
      let rest = "";
      const text = new TextDecoder();
      for await (const chunk of ear.stdout) {
        const lines = (rest + text.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        for (const l of lines) took(Heard.parse(JSON.parse(l)));
      }
      [ear, ready, behind, speaking, writing] = [undefined, false, false, false, 0];
      if (stopped) return;
      console.error("the speech model ended, so only the call's captions are heard");
      await Bun.sleep(START_AGAIN_MS);
    }
  })().catch((e: unknown) => {
    ready = false;
    ear?.kill("SIGKILL");
    console.error("the speech model failed, so only the call's captions are heard", e);
  });

  return {
    /** Whether what is said now is written down here. */
    up: () => ready && !behind,
    /** Whether words of what was just said may still come. */
    busy: () => ready && !behind && (speaking || writing > 0),
    /** Whether somebody is talking now, not just making a noise; undefined while it can't tell. */
    talking: () => (ready ? speaking : undefined),
    sound(frame: Uint8Array): void {
      if (!ear || stopped) return;
      void ear.stdin.write(frame);
      void ear.stdin.flush();
    },
    stop(): void {
      stopped = true;
      ear?.kill("SIGKILL");
    },
  };
}
