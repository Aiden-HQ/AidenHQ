// The reviewer-eval gate's verdict and cache key (eval-gate.sh): whether the changed files touch the reviewer's code, and a hash
// of the reviewer files' object ids at the head and at the judging commit. argv[2] is the evalgate.ts to judge with.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const { touchesReviewer } = await import(pathToFileURL(process.argv[2]!).href) as { touchesReviewer: (files: string[]) => boolean };
const t = process.env.RUNNER_TEMP!;
const read = (f: string) => readFileSync(`${t}/${f}`, "utf8").split("\0");
const hit = touchesReviewer(read("changed").filter(Boolean));
// an entry it cannot parse counts (fail closed)
const key = (f: string) => createHash("sha256").update(read(f).filter((e) => { const tab = e.indexOf("\t"); return tab < 0 ? e.trim() !== "" : touchesReviewer([e.slice(tab + 1)]); }).join("\0")).digest("hex").slice(0, 32);
console.log(`Touches the AI reviewer: ${hit}`);
appendFileSync(process.env.GITHUB_OUTPUT!, `eval=${hit}\neval_key=${key("head.tree")}-${key("judge.tree")}\n`);
