// The speech model, fetched once into the service's own volume: each file pinned to a commit and checked against its digest.
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { finished } from "node:stream/promises";

const HOME = "/data/speech";
/** NVIDIA Parakeet TDT 0.6B v3 (25 European languages, CC-BY-4.0) as sherpa-onnx int8, and Silero VAD v6.3 (MIT). See NOTICE. */
const VERSION = "parakeet-tdt-0.6b-v3-int8-1";
const PARAKEET = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/47ae16ffe8296c615b38407145d645adf5f9e8c0/";
const FILES = {
  "encoder.int8.onnx": [PARAKEET, "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8"],
  "decoder.int8.onnx": [PARAKEET, "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5"],
  "joiner.int8.onnx": [PARAKEET, "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98"],
  "tokens.txt": [PARAKEET, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"],
  "silero_vad.onnx": ["https://raw.githubusercontent.com/snakers4/silero-vad/63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01/src/silero_vad/data/", "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31"],
} as const;

async function fetched(name: keyof typeof FILES): Promise<void> {
  const [from, sum] = FILES[name];
  const to = `${HOME}/${VERSION}/${name}`;
  if (existsSync(to)) return;
  const r = await fetch(from + name, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!r.ok || !r.body) throw new Error(`${name}: ${r.status}`);
  const hash = new Bun.CryptoHasher("sha256");
  const part = createWriteStream(`${to}.part`);
  for await (const chunk of r.body) {
    hash.update(chunk);
    if (!part.write(chunk)) await new Promise((go) => part.once("drain", go));
  }
  await finished(part.end());
  if (hash.digest("hex") !== sum) throw new Error(`${name} is not the file it should be`);
  renameSync(`${to}.part`, to);
}

let fetching: Promise<string | undefined> | undefined;
/** Where the model is, once all of it is here. After a failure the next call tries again. */
export function model(): Promise<string | undefined> {
  return (fetching ??= (async () => {
    try {
      mkdirSync(`${HOME}/${VERSION}`, { recursive: true });
      for (const old of readdirSync(HOME)) if (old !== VERSION) rmSync(`${HOME}/${old}`, { recursive: true, force: true });
      for (const name of Object.keys(FILES) as (keyof typeof FILES)[]) await fetched(name);
      return `${HOME}/${VERSION}`;
    } catch (e) {
      console.error("the speech model could not be fetched, so only the call's captions are heard", e);
      fetching = undefined;
      return undefined;
    }
  })());
}
