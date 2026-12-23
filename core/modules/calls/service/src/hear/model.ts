// The speech model, fetched once into the service's own volume: each file pinned to a commit and checked against its digest.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";

const HOME = "/data/speech";
/** NVIDIA Parakeet TDT 0.6B v3 (25 European languages, CC-BY-4.0) as sherpa-onnx int8, and Silero VAD v6.3 (MIT). See NOTICE. */
const VERSION = "parakeet-tdt-0.6b-v3-int8-1";
const PARAKEET = "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/47ae16ffe8296c615b38407145d645adf5f9e8c0/";
const FILES: { name: string; from: string; sum: string }[] = [
  { name: "encoder.int8.onnx", from: PARAKEET, sum: "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8" },
  { name: "decoder.int8.onnx", from: PARAKEET, sum: "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5" },
  { name: "joiner.int8.onnx", from: PARAKEET, sum: "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98" },
  { name: "tokens.txt", from: PARAKEET, sum: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d" },
  { name: "silero_vad.onnx", from: "https://raw.githubusercontent.com/snakers4/silero-vad/63d4a2a7bfce8cd9bb39ed8fa0afcb5236d73e01/src/silero_vad/data/", sum: "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31" },
];

async function fetched({ name, from, sum }: (typeof FILES)[number]): Promise<void> {
  const to = `${HOME}/${VERSION}/${name}`;
  if (existsSync(to)) return;
  const r = await fetch(from + name, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!r.ok || !r.body) throw new Error(`${name}: ${r.status}`);
  const hash = new Bun.CryptoHasher("sha256");
  const part = await open(`${to}.part`, "w");
  try {
    for await (const chunk of r.body) {
      hash.update(chunk);
      await part.writeFile(chunk);
    }
  } finally {
    await part.close();
  }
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
      for (const file of FILES) await fetched(file);
      return `${HOME}/${VERSION}`;
    } catch (e) {
      console.error("the speech model could not be fetched, so only the call's captions are heard", e);
      fetching = undefined;
      return undefined;
    }
  })());
}
