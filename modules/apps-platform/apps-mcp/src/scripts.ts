import { readFileSync } from "node:fs";

/**
 * A renderer or probe script for `node -e`: the named files of ./scripts joined, under one `VARS` constant holding the
 * values only this side knows (timeouts, caps). The files are plain CommonJS so they are linted like any other code.
 */
export const script = (vars: Record<string, unknown>, ...names: string[]) =>
  `const VARS = ${JSON.stringify(vars)};\n` + names.map((n) => readFileSync(new URL(`./scripts/${n}.cjs`, import.meta.url), "utf8")).join("");
