import { readFileSync } from "node:fs";

/**
 * A renderer or probe script for `node -e`: the named files of ./scripts joined, under one `VARS` constant holding the
 * values only this side knows (timeouts, caps). `one-shot.cjs` goes first: it reads the request from the file path in
 * argv[1] when the platform mounted one, and from stdin otherwise. The files are plain CommonJS so they are linted
 * like any other code.
 */
const oneShot = readFileSync(new URL("./scripts/one-shot.cjs", import.meta.url), "utf8");
export const script = (vars: Record<string, unknown>, ...names: string[]) =>
  `const VARS = ${JSON.stringify(vars)};\n${oneShot}` + names.map((n) => readFileSync(new URL(`./scripts/${n}.cjs`, import.meta.url), "utf8")).join("");
