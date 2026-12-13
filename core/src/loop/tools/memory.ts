import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { forget, note, read as memoryRead, rewrite } from "../../memory/index.ts";
import { holds } from "../../policy/index.ts";
import { dayIn } from "../../schedule/index.ts";
import { error, ok, refOf, stale, type Handlers } from "../core-kit.ts";

// What an agent knows: its memory, its skills and the owner's profile.

// A page of `memory_read` stays inside one fenced tool result.
const MEMORY_PAGE = 12_000;

// A source is `src`; `source` is the same word, and either is taken.
const NO_SOURCE = "a source `src` is required: the task (#12) or https link that showed the fact";

export const MEMORY_HANDLERS = {
  memory_note: async ({ e, a, ws, name, read }, p) => {
    const src = p.src ?? p.source;
    if (src === undefined) return error("bad_source", NO_SOURCE);
    const day = dayIn(e.facts().timezone, e.now());
    const r = await read(async (tx) => {
      if (!(await holds(tx, refOf(a)))) throw stale();
      return note(tx, ws, a.agent, { fact: p.fact, src, day, ends: p.ends, drop: p.drop }, { attempt: a.attempt, effectKey: a.effectKey(name), item: a.item, now: e.now() });
    });
    return "ok" in r ? ok("noted") : error(r.code, r.why);
  },
  memory_forget: async ({ e, a, ws, name, read }, p) => {
    const r = await read(async (tx) => {
      if (!(await holds(tx, refOf(a)))) throw stale();
      return forget(tx, ws, a.agent, p.fact, { attempt: a.attempt, effectKey: a.effectKey(name), item: a.item, now: e.now() });
    });
    return "ok" in r ? ok(`forgot ${r.forgotten} fact(s)`) : error(r.code, r.why);
  },
  memory_read: async ({ e, a, ws, read }, p) => {
    const m = await read(async (tx) => {
      if (!(await holds(tx, refOf(a)))) throw stale();
      return memoryRead(tx, ws, a.agent, e.now(), { from: p.from ?? 0, ...(p.digest ? { digest: p.digest } : {}), page: MEMORY_PAGE });
    });
    return "kind" in m ? error(m.code, m.why) : ok(JSON.stringify(m));
  },
  memory_rewrite: async ({ e, a, ws, name, read }, p) => {
    const bare = p.facts.findIndex((f) => (f.src ?? f.source) === undefined);
    if (bare >= 0) return error("bad_source", `facts[${bare}]: ${NO_SOURCE}`);
    const facts = p.facts.map(({ source, src, ...f }) => ({ ...f, src: src ?? source ?? "" }));
    const r = await read(async (tx) => {
      if (!(await holds(tx, refOf(a)))) throw stale();
      return rewrite(tx, ws, a.agent, { facts, digest: p.digest }, { attempt: a.attempt, effectKey: a.effectKey(name), item: a.item, now: e.now() });
    });
    return "ok" in r ? ok(r.lines === undefined ? `memory rewritten: ${r.size} characters` : `memory rewritten: ${r.lines} line(s) now (${r.before} before), ${r.size} characters`) : error(r.code, r.why);
  },
  skill_read: async ({ e, read }, p) => {
    if (!e.agentSkills.includes(p.id)) return error("not_your_skill", `${p.id.slice(0, 80)} is not one of your skills`);
    const s = e.skills().get(p.id);
    if (!s) return error("unknown_skill", `skill ${p.id.slice(0, 80)} is not loaded`);
    // A reference by the name it lists or the path its skill links (`references/slack.md`).
    const ref = p.ref?.replace(/^(?:\.\/)?references\//, "").replace(/\.md$/, "");
    if (ref !== undefined && !s.refs.includes(ref)) return error("unknown_reference", `${p.id} has no reference ${(p.ref ?? "").slice(0, 80)}`);
    const file = ref === undefined ? s.file : join(dirname(s.file), "references", `${ref}.md`);
    const text = await read(async () => readFileSync(file, "utf8"));
    return ok(z.string().parse(text));
  },
  owner_profile: async ({ ws, read }) => {
    const text = await read(async (tx) => z.string().catch("").parse((await tx.query("select value from core.settings where workspace_id = $1 and key = 'owner_profile'", [ws])).rows[0]?.value));
    return ok(text.trim() || "The owner has recorded no profile or decisions yet.");
  },
} satisfies Partial<Handlers>;
