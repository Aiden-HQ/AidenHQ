// A program of its own, so the model's memory and work end with the call: the call's sound comes in on stdin (16 kHz mono s16le) and
// each stretch of speech goes out as one JSON line. Nothing is kept: a stretch is let go once it is words.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Heard } from "./index.ts";

const RATE = 16_000;
const WINDOW = 512;
/** Quiet this long ends a stretch. */
const PAUSE_S = 0.5;
/** Talk without a pause is written down in stretches of about this. */
const LONGEST_S = 15;
/** Sound given to the model before and after a stretch, so its first word is whole. */
const EDGE = RATE * 0.3;

type Stream = { acceptWaveform(x: { sampleRate: number; samples: Float32Array }): void };
type Sherpa = {
  OfflineRecognizer: new (config: unknown) => { createStream(): Stream; decodeAsync(s: Stream): Promise<{ text: string }> };
  Vad: new (config: unknown, seconds: number) => { acceptWaveform(samples: Float32Array): void; isEmpty(): boolean; isDetected(): boolean; front(external?: boolean): { start: number; samples: Float32Array }; pop(): void };
};

const [dir = "", name = ""] = Bun.argv.slice(2);
const sherpa = createRequire(import.meta.url)("sherpa-onnx-node") as Sherpa;

/** The name in the fewest of the model's own pieces: words it is told to expect. None where it has no such letters. */
function pieces(word: string, known: Set<string>): string[] {
  const best: (string[] | undefined)[] = [[]];
  for (let i = 0; i < word.length; i++) {
    const so = best[i];
    if (!so) continue;
    for (let j = i + 1; j <= word.length; j++) if (known.has(word.slice(i, j)) && (best[j]?.length ?? Infinity) > so.length + 1) best[j] = [...so, word.slice(i, j)];
  }
  return best[word.length] ?? [];
}

const known = new Set((await Bun.file(`${dir}/tokens.txt`).text()).split("\n").map((l) => l.slice(0, l.lastIndexOf(" "))));
const hint = pieces(`▁${name.trim().replace(/\s+/g, "▁")}`, known).join(" ");
const hints = `/tmp/hint-${process.pid}.txt`;
if (hint) writeFileSync(hints, `${hint}\n`);

const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: RATE, featureDim: 80 },
  modelConfig: {
    transducer: { encoder: `${dir}/encoder.int8.onnx`, decoder: `${dir}/decoder.int8.onnx`, joiner: `${dir}/joiner.int8.onnx` },
    tokens: `${dir}/tokens.txt`, numThreads: 2, provider: "cpu", modelType: "nemo_transducer", modelingUnit: "",
  },
  ...(hint ? { decodingMethod: "modified_beam_search", maxActivePaths: 4, hotwordsFile: hints, hotwordsScore: 3 } : {}),
});
const vad = new sherpa.Vad({
  sileroVad: { model: `${dir}/silero_vad.onnx`, threshold: 0.5, minSpeechDuration: 0.1, minSilenceDuration: PAUSE_S, maxSpeechDuration: LONGEST_S, windowSize: WINDOW },
  sampleRate: RATE, numThreads: 1, provider: "cpu",
}, 60);

async function words(samples: Float32Array): Promise<string> {
  const s = recognizer.createStream();
  s.acceptWaveform({ sampleRate: RATE, samples });
  return (await recognizer.decodeAsync(s)).text.trim();
}
const tell = (h: Heard) => process.stdout.write(`${JSON.stringify(h)}\n`);

await words(new Float32Array(RATE));
tell({ ready: true });

/** The last of the sound, from sample `first` on: what a stretch is cut from. */
let kept = new Float32Array(0);
let first = 0;
const KEEP = RATE * (LONGEST_S + 10);
let speaking = false;
let last: Promise<void> = Promise.resolve();

function hear(window: Float32Array): void {
  const next = new Float32Array(Math.min(kept.length, KEEP) + window.length);
  next.set(kept.subarray(Math.max(0, kept.length - KEEP)));
  next.set(window, next.length - window.length);
  first += kept.length + window.length - next.length;
  kept = next;
  vad.acceptWaveform(window);
  const total = first + kept.length;
  const at = (sample: number) => Date.now() - ((total - sample) / RATE) * 1_000;
  for (; !vad.isEmpty(); vad.pop()) {
    const { start, samples } = vad.front(false);
    const end = start + samples.length;
    const [from, to] = [at(start), at(end)];
    const sound = kept.slice(Math.max(0, start - EDGE - first), Math.max(0, end + EDGE - first));
    tell({ from, to });
    last = last.then(async () => {
      const began = performance.now();
      const text = await words(sound).catch((e: unknown) => (console.error("a stretch of speech was not written down", e), ""));
      tell({ from, to, text, took: Math.round(performance.now() - began) });
    });
  }
  if (vad.isDetected() !== speaking) tell({ speaking: (speaking = !speaking) });
}

let rest = Buffer.alloc(0);
for await (const chunk of Bun.stdin.stream()) {
  rest = Buffer.concat([rest, chunk]);
  for (; rest.length >= WINDOW * 2; rest = rest.subarray(WINDOW * 2)) hear(Float32Array.from({ length: WINDOW }, (_, i) => rest.readInt16LE(i * 2) / 32_768));
}
await last;
