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

/** Words that take longer than this, a few times running, come too late to answer: the captions alone do better. */
const LATE_MS = 4_000;
const LATE_TIMES = 3;

export type Hearing = ReturnType<typeof hearing>;

/** Starts once the model is here. `words` gets each stretch; `gone` is called when it stops hearing, for whatever reason. */
export function hearing(name: string, words: (s: Speech) => void, gone: () => void) {
  let ear: ReturnType<typeof start> | undefined;
  let up = false;
  let speaking = false;
  let writing = 0;
  let late = 0;
  let stopped = false;

  function start(dir: string) {
    return spawn(["bun", new URL("./words.ts", import.meta.url).pathname, dir, name], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  }
  function stop(why?: string): void {
    if (stopped) return;
    stopped = true;
    up = false;
    ear?.kill("SIGKILL");
    if (why) console.error(`${why}, so only the call's captions are heard`);
    gone();
  }
  function took(h: Heard): void {
    if ("ready" in h) up = true;
    else if ("speaking" in h) speaking = h.speaking;
    else if (h.text === undefined) writing++;
    else {
      writing--;
      late = Date.now() - h.to > LATE_MS ? late + 1 : 0;
      if (/[\p{L}\p{N}]/u.test(h.text)) words({ from: h.from, to: h.to, text: h.text });
      if (late >= LATE_TIMES) stop("the speech model is too slow on this server");
    }
  }
  void (async () => {
    const dir = await model();
    if (!dir || stopped) return stop();
    ear = start(dir);
    let rest = "";
    const text = new TextDecoder();
    for await (const chunk of ear.stdout) {
      const lines = (rest + text.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const l of lines) took(Heard.parse(JSON.parse(l)));
    }
    stop("the speech model ended");
  })().catch((e: unknown) => {
    console.error(e);
    stop("the speech model failed");
  });

  return {
    /** Whether what is said now is written down here. */
    up: () => up,
    /** Whether words of what was just said may still come. */
    busy: () => up && (speaking || writing > 0),
    sound(frame: Uint8Array): void {
      if (!ear || stopped) return;
      void ear.stdin.write(frame);
      void ear.stdin.flush();
    },
    stop: () => stop(),
  };
}
