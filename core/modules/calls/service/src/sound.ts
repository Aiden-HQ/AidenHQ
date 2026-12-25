// The call's virtual speaker and microphone (../pulse.pa). What the call plays is measured for loudness, handed to `heard` and thrown
// away: no sound is kept, written to disk or sent anywhere.
import { spawn, type Subprocess } from "bun";
import { mkdirSync, rmSync } from "node:fs";
import type { z } from "zod";
import type { SayReply } from "../../src/contract.ts";

const RUNTIME = "/tmp/pulse";
/** For every program that uses the sound server, Chromium included. */
export const SOUND_ENV = { XDG_RUNTIME_DIR: RUNTIME };

const RATE = 16_000;
const FRAME_BYTES = (RATE / 50) * 2; // 20 ms
/** Quieter than this is never somebody talking (about -45 dB). */
const LOUD = 32_768 * 10 ** (-45 / 20);
/** Somebody has taken the floor when this many of the last frames are speech: a second of it, a few words. A "yeah" is shorter. */
const TALKING = { loud: 50, of: 75 };
const QUIET_MS = 600;
/** A lively talk can leave no gap for a while. */
const QUIET_WITHIN_MS = 20_000;
/** Handed to the sound server ahead of time: little enough that a stop is heard at once. */
const AHEAD_MS = 60;

type Said = z.infer<typeof SayReply>;
type Wav = { rate: number; channels: number; pcm: Uint8Array };

/** 16-bit PCM, or null for anything else. */
export function wav(b: Uint8Array): Wav | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (at: number) => String.fromCharCode(...b.subarray(at, at + 4));
  if (b.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let format: { rate: number; channels: number } | undefined;
  for (let at = 12; at + 8 <= b.length;) {
    const size = v.getUint32(at + 4, true);
    if (tag(at) === "fmt " && size >= 16 && at + 24 <= b.length) {
      const [channels, rate, bits] = [v.getUint16(at + 10, true), v.getUint32(at + 12, true), v.getUint16(at + 22, true)];
      if (v.getUint16(at + 8, true) !== 1 || bits !== 16 || ![1, 2].includes(channels) || rate < 8_000 || rate > 48_000) return null;
      format = { rate, channels };
    }
    if (tag(at) === "data") {
      // A streamed file gives a made-up length: what is there counts.
      const end = Math.min(b.length, at + 8 + size);
      const pcm = b.subarray(at + 8, end - ((end - at) % (2 * (format?.channels ?? 1))));
      return format && pcm.length ? { ...format, pcm } : null;
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/** The same words in less time, at the same pitch. As it was made when that fails: slower is better than silent. */
export async function faster(w: Wav, speed: number): Promise<Wav> {
  if (speed === 1) return w;
  const raw = ["-t", "raw", "-r", String(w.rate), "-e", "signed", "-b", "16", "-c", String(w.channels), "-"];
  try {
    const p = spawn(["sox", "-V1", ...raw, ...raw, "tempo", "-s", String(speed)], { stdin: w.pcm, stdout: "pipe", stderr: "inherit" });
    const pcm = new Uint8Array(await new Response(p.stdout).arrayBuffer());
    if ((await p.exited) === 0 && pcm.length) return { ...w, pcm };
  } catch (e) {
    console.error("the voice could not be sped up", e);
  }
  return w;
}

export type Sound = Awaited<ReturnType<typeof startSound>>;

/** `talking`: whether what is heard now is speech; undefined when nobody can tell, and then loud is enough. */
export async function startSound(onExit: () => void, heard: (frames: Uint8Array) => void, talking: () => boolean | undefined) {
  rmSync(RUNTIME, { recursive: true, force: true });
  mkdirSync(RUNTIME, { mode: 0o700 });
  mkdirSync("/data/home", { recursive: true });
  const env = { ...process.env, ...SOUND_ENV };
  const start = (cmd: string[]) => {
    const p = spawn(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    void p.exited.then(() => stopped || onExit());
    return p;
  };
  let stopped = false;
  const server = start(["pulseaudio", "-n", "-F", new URL("../pulse.pa", import.meta.url).pathname, "--exit-idle-time=-1", "--daemonize=no", "--log-target=stderr"]);
  for (let i = 0; (await spawn(["pactl", "info"], { env, stdout: "ignore", stderr: "ignore" }).exited) !== 0; i++) {
    if (i > 100 || server.exitCode !== null) {
      stopped = true;
      server.kill("SIGKILL");
      throw new Error("the sound server did not start");
    }
    await Bun.sleep(100);
  }
  const ear = start(["parec", "--device=call_out.monitor", "--format=s16le", `--rate=${RATE}`, "--channels=1", "--latency-msec=20", "--raw"]);

  let recent: boolean[] = [];
  let lastLoud = -Infinity;
  let speaking: { player: Subprocess<"pipe", "ignore", "inherit">; interrupted: boolean } | null = null;
  function hear(frame: Buffer): void {
    let sum = 0;
    for (let i = 0; i < frame.length; i += 2) sum += frame.readInt16LE(i) ** 2;
    const loud = Math.sqrt(sum / (frame.length / 2)) > LOUD && talking() !== false;
    if (loud) lastLoud = performance.now();
    recent = [...recent, loud].slice(-TALKING.of);
    if (speaking && talked()) hush();
  }
  const talked = () => recent.filter(Boolean).length >= TALKING.loud;
  function hush(): void {
    if (!speaking) return;
    speaking.interrupted = true;
    // Killed rather than closed: whatever is still queued must not be heard.
    speaking.player.kill("SIGKILL");
  }
  void (async () => {
    let rest = Buffer.alloc(0);
    for await (const chunk of ear.stdout) {
      heard(chunk);
      rest = Buffer.concat([rest, chunk]);
      for (; rest.length >= FRAME_BYTES; rest = rest.subarray(FRAME_BYTES)) hear(rest.subarray(0, FRAME_BYTES));
    }
  })();

  return {
    /** Speaks into the microphone after a quiet moment, or at once when it goes on from the last sentence, and stops when somebody talks. */
    async say({ rate, channels, pcm }: Wav, goesOn = false): Promise<Said> {
      if (goesOn && talked()) return { result: "interrupted" };
      for (const end = performance.now() + QUIET_WITHIN_MS; !goesOn && performance.now() - lastLoud < QUIET_MS; await Bun.sleep(20)) {
        if (stopped) return { result: "not_started", reason: "call_over" };
        if (performance.now() > end) return { result: "not_started", reason: "others_talking" };
      }
      if (stopped) return { result: "not_started", reason: "call_over" };
      const player = spawn(["pacat", "--playback", "--device=voice", "--format=s16le", `--rate=${rate}`, `--channels=${channels}`, "--latency-msec=40", "--raw"], { env, stdin: "pipe", stdout: "ignore", stderr: "inherit" });
      const mine = { player, interrupted: false };
      if (!goesOn) recent = [];
      speaking = mine;
      try {
        const perMs = (rate * channels * 2) / 1_000;
        const started = performance.now();
        for (let at = 0; at < pcm.length && player.exitCode === null && !mine.interrupted; await Bun.sleep(20)) {
          const upTo = Math.min(pcm.length, Math.floor(((performance.now() - started + AHEAD_MS) * perMs) / (2 * channels)) * 2 * channels);
          player.stdin.write(pcm.subarray(at, upTo));
          await player.stdin.flush();
          at = upTo;
        }
        if (!mine.interrupted) await player.stdin.end();
      } catch (e) {
        if (!mine.interrupted) console.error("the voice was cut off", e);
      }
      const code = await player.exited;
      speaking = null;
      return { result: mine.interrupted || code !== 0 ? "interrupted" : "spoken" };
    },
    stop(): void {
      stopped = true;
      hush();
      ear.kill();
      server.kill();
    },
  };
}
