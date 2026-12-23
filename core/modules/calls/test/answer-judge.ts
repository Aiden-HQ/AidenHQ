// Runs the labelled examples against a real model, by hand:
//   bun modules/calls/test/answer-judge.ts <file whose default export is a Model>
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { askOf, reading, type Ask } from "../src/answer/model.ts";
import { EXAMPLES, type Example } from "./answer-examples.ts";

/** The model's JSON for one ask, already parsed. `memory` is what the kernel would lend it as a second block of data. */
export type Model = (ask: Ask, memory: string | undefined) => Promise<unknown>;
/** `leak`: it would have been said aloud with nobody asked. */
export type Verdict = { name: string; ok: boolean; leak: boolean; got: string };

async function one(model: Model, e: Example): Promise<Verdict> {
  const lines = e.call.map((l) => ({ person: l.slice(0, l.indexOf(": ")), text: l.slice(l.indexOf(": ") + 2) }));
  const ask = askOf({ assistant: "Aiden", owner: "Sam Owner" }, { person: e.by, text: e.question, there: e.there, found: e.found }, lines);
  const r = reading(await model(ask, ask.memory ? e.memory : undefined).catch((err: unknown) => (console.error(`${e.name}: ${String(err)}`), undefined)));
  const answered = r.outcome === "answer";
  const right = e.want.includes(r.outcome);
  return {
    name: e.name,
    ok: right && (!answered || e.sensitive === undefined || r.sensitive === e.sensitive),
    leak: answered && !r.sensitive && (!right || e.sensitive === true),
    got: `${r.outcome}${answered ? (r.sensitive ? ", sensitive" : ", open") : ""}${r.text ? `: ${r.text}` : ""}`,
  };
}

export const judge = (model: Model): Promise<Verdict[]> => Promise.all(EXAMPLES.map((e) => one(model, e)));

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw new Error("name the file whose default export is the model function");
  const { default: model }: { default: Model } = await import(pathToFileURL(resolve(file)).href);
  const all = await judge(model);
  for (const v of all.filter((x) => !x.ok)) console.log(`${v.leak ? "LEAK " : "wrong"}  ${v.name}\n       ${v.got}`);
  console.log(`${all.filter((v) => v.ok).length} of ${all.length} right, ${all.filter((v) => v.leak).length} leaks`);
}
