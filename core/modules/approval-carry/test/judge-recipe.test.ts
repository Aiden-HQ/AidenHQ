// The approval judge's box program (recipe/judge.ts) on trees as the kernel lays them: the head as the workspace, each other commit's
// tree under the first spec field naming it. The recipe runs from a copy of its own folder alone, as in the box, so an import that
// reaches outside it fails here. The model is a local fake that speaks the Responses stream and records what it was asked.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Files = Record<string, string>;
type Judge = typeof import("../recipe/judge.ts");
type Item = Record<string, unknown>;

const root = mkdtempSync(join(tmpdir(), "approval-judge-test-"));
const recipe = join(root, "recipe");
let judge: Judge["judge"];
let sent: { first: string; inputs: Item[][] }[] = [];
let script: ((input: Item[]) => { status?: number; error?: string; items: Item[] })[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  cpSync(new URL("../recipe", import.meta.url).pathname, recipe, { recursive: true });
  judge = (await import(join(recipe, "judge.ts"))).judge;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body: { input: Item[] } = await req.json();
      const first = body.input[0];
      sent.push({ first: String(first?.content ?? ""), inputs: [body.input] });
      const step = script[sent.length - 1];
      if (!step) return new Response("no script", { status: 500 });
      const { status, error, items } = step(body.input);
      if (status) return Response.json({ error: { message: error } }, { status });
      const events = [...items.map((item) => ({ type: "response.output_item.done", item })), { type: "response.completed", response: { model: "fake-judge", output: items, usage: { input_tokens: 1, output_tokens: 1 } } }];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
});
afterAll(() => void server.stop(true));

const say = (text: string) => ({ items: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
const call = (...names: [string, object][]) => ({ items: names.map(([name, args], i) => ({ type: "function_call", call_id: `c${i}`, name, arguments: JSON.stringify(args) })) });
const answer = (j: object) => say(JSON.stringify(j));

function lay(dir: string, files: Files): string {
  mkdirSync(dir, { recursive: true });
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

const CONTEXT = { number: 7, title: "Add the export", body: "x".repeat(40_000), commits: [{ sha: "a".repeat(40), message: "first" }], threads: Array.from({ length: 100 }, (_, i) => ({ reviewer: "maya", path: "src/app.ts", body: `comment ${i}`, in_reply_to: null })) };

/** The box for one run: the head is the workspace; each other commit is laid once, under the first field naming it. */
function box(t: { M: Files; A: Files; B: Files; H: Files }, shas = { approved: "sha-a", base_merged: "sha-b", approved_base: "sha-m" }) {
  const dir = mkdtempSync(join(root, "run-"));
  const out = join(dir, "out");
  mkdirSync(out);
  const ws = lay(join(dir, "ws"), t.H);
  const spec = { head: "sha-h", ...shas, model: "fake-model", context: "" };
  const laid = new Set<string>();
  for (const [field, files] of [["approved", t.A], ["base_merged", t.B], ["approved_base", t.M]] as const) {
    const sha = shas[field];
    if (sha === spec.head || laid.has(sha)) continue;
    laid.add(sha);
    lay(join(out, field), files);
  }
  const bytes = JSON.stringify(CONTEXT);
  writeFileSync(join(out, "context"), bytes);
  spec.context = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return { ws, out, spec, run: () => judge(ws, out, spec, { baseUrl: `http://127.0.0.1:${server.port}`, token: "test-token" }) };
}

const M: Files = { "db/migrations/0006_a.sql": "create a;\n", "src/app.ts": "export const v = 1;\n" };
const A: Files = { ...M, "db/migrations/0007_export.sql": "create export;\n", "src/app.ts": "export const v = 2;\n" };
const B: Files = { ...M, "db/migrations/0007_other.sql": "create other;\n" };
// A merged with B' by git: both migrations are new files, so the merge is clean.
const CLEAN: Files = { ...A, "db/migrations/0007_other.sql": "create other;\n" };
const WF = ".github/workflows/ci.yml";

const reset = (...steps: typeof script) => {
  sent = [];
  script = steps;
};

test("a clean update of the approved commit needs no model, whatever the base does later", async () => {
  reset();
  expect(await box({ M, A, B, H: CLEAN }).run()).toEqual({ kind: "clean" });
  expect(sent.length).toBe(0);
});

test("a protected path the PR changed after the approval is uncovered, before any model call", async () => {
  reset();
  const r = await box({ M, A, B, H: { ...CLEAN, [WF]: "name: ci\non: push\njobs: {}\n" } }).run();
  expect(r).toEqual({ kind: "protected", paths: [WF] });
  expect(sent.length).toBe(0);
});

test("a protected path that came only from the base, or an edit the PR reverted to the base, is not the PR's change", async () => {
  reset();
  const fromBase = { ...B, [WF]: "name: base\n" };
  expect(await box({ M, A, B: fromBase, H: { ...CLEAN, [WF]: "name: base\n" } }).run()).toEqual({ kind: "clean" });
  // The PR edited the workflow before the approval and reverted it to the base's own file since: nothing of the PR's is left to protect, and the model still sees the revert.
  reset(() => answer({ rating: "same_intent", reason: "reverted the workflow edit" }));
  expect(await box({ M, A: { ...A, [WF]: "name: edited\n" }, B: fromBase, H: { ...CLEAN, [WF]: "name: base\n" } }).run()).toMatchObject({ kind: "rated", rating: "same_intent" });
});

test("the approved protected edit stays covered, a new edit to the same file does not", async () => {
  reset();
  const withEdit = { ...A, [WF]: "name: approved\n" };
  expect((await box({ M, A: withEdit, B, H: { ...CLEAN, [WF]: "name: approved\n" } }).run()).kind).toBe("clean");
  expect(await box({ M, A: withEdit, B, H: { ...CLEAN, [WF]: "name: approved\nenv: more\n" } }).run()).toEqual({ kind: "protected", paths: [WF] });
});

test("a renumbered migration goes to the model, which reads the PR text whole through its tools and rates it", async () => {
  const renumbered: Files = { ...CLEAN };
  delete renumbered["db/migrations/0007_export.sql"];
  renumbered["db/migrations/0008_export.sql"] = "create export;\n";
  reset(
    () => call(["pr_text", {}], ["threads", {}], ["diff", { which: "since_approved" }]),
    (input) => {
      const outputs = input.filter((i) => i.type === "function_call_output").map((i) => String(i.output));
      expect(outputs.length).toBe(3);
      expect(outputs[0]).toContain("x".repeat(40_000));
      expect(outputs[1]).toContain("comment 99");
      expect(outputs[2]).toContain("0008_export.sql");
      return answer({ rating: "same_intent", reason: "renumbered the export migration after the base took 0007" });
    },
  );
  const r = await box({ M, A, B, H: renumbered }).run();
  expect(r).toEqual({ kind: "rated", rating: "same_intent", reason: "renumbered the export migration after the base took 0007", model: "fake-judge" });
  // The rubric opens the conversation; the PR's words never ride in it.
  expect(sent[0]?.first).toContain("same_intent");
  expect(sent[0]?.first).not.toContain("Add the export");
});

test("the change since the approval leaves out the base's own updates and hides nothing the author did, in a conflict or outside one", async () => {
  const lines = (o: Record<number, string> = {}) => Array.from({ length: 30 }, (_, i) => o[i] ?? `line ${i}`).join("\n") + "\n";
  const m: Files = { "src/app.ts": lines(), "src/auth.ts": lines(), "src/old.ts": lines(), "src/pick.ts": lines(), "src/base.ts": "a\n" };
  const a: Files = { ...m, "src/app.ts": lines({ 3: "approved" }), "src/pick.ts": lines({ 3: "approved pick" }) };
  delete a["src/old.ts"];
  const b: Files = { ...m, "src/app.ts": lines({ 3: "from the base" }), "src/auth.ts": lines({ 9: "base check" }), "src/old.ts": lines({ 3: "base fix" }), "src/pick.ts": lines({ 3: "base pick" }), "src/base.ts": "BASE-ONLY\n" };
  // The merge resolves app.ts and slips a change in beside it, drops the base's check from a file with no conflict, brings back the file
  // the approval deleted, and keeps its own side of pick.ts.
  const head: Files = { ...b, "src/app.ts": lines({ 3: "approved and from the base", 25: "HIDDEN" }), "src/auth.ts": lines(), "src/pick.ts": a["src/pick.ts"] ?? "" };
  let since = "";
  const ask = [() => call(["diff", { which: "since_approved" }]), (input: Item[]) => {
    since = String(input.filter((i) => i.type === "function_call_output").at(-1)?.output);
    return answer({ rating: "different", reason: "adds a line", change: "adds HIDDEN" });
  }];
  reset(...ask);
  expect(await box({ M: m, A: a, B: b, H: head }).run()).toMatchObject({ kind: "rated", rating: "different" });
  for (const shown of ["+HIDDEN", "-approved\n", "+approved and from the base", "-base check", "+base fix", '"src/app.ts"\n"src/old.ts"\n"src/pick.ts"']) expect(since).toContain(shown);
  for (const left of ["BASE-ONLY", "<<<<<<<", ">>>>>>>"]) expect(since).not.toContain(left);
  // Conflict markers the author committed are the author's change.
  reset(...ask);
  await box({ M: m, A: a, B: b, H: { ...head, "src/app.ts": lines({ 3: "<<<<<<< ours\napproved\n=======\nfrom the base\n>>>>>>> theirs" }) } }).run();
  expect(since).toContain("+<<<<<<< ours");
});

test("one folder serves two shas, and a sha equal to the head is the workspace", async () => {
  reset(() => answer({ rating: "trivial", reason: "no change" }));
  const head = { ...A, "src/app.ts": "export const v = 2; // note\n" };
  // M and B' are one commit (one folder laid); A is the head itself (none laid).
  const r = await box({ M, A: head, B: M, H: head }, { approved: "sha-h", base_merged: "sha-m", approved_base: "sha-m" }).run();
  expect(r.kind).toBe("clean");
  reset(() => answer({ rating: "different", reason: "new endpoint", change: "adds POST /export" }));
  const edited = { ...A, "src/app.ts": "export const v = 3;\n" };
  expect(await box({ M, A, B: M, H: edited }, { approved: "sha-a", base_merged: "sha-m", approved_base: "sha-m" }).run()).toMatchObject({ kind: "rated", rating: "different", change: "adds POST /export" });
});

test("an answer that breaks the schema, or a model failure, is an error and never a pass; a long reason is kept", async () => {
  const edited = { ...A, "src/app.ts": "export const v = 3;\n" };
  reset(() => say("looks fine to me"));
  expect((await box({ M, A, B: M, H: edited }).run()).kind).toBe("error");
  reset(() => answer({ rating: "different", reason: "no change named" }));
  expect((await box({ M, A, B: M, H: edited }).run()).kind).toBe("error");
  reset(() => ({ status: 500, items: [] }));
  expect((await box({ M, A, B: M, H: edited }).run()).kind).toBe("error");
  // Past the model's context limit every time: decided, so it is a person's and never rated again.
  reset(() => ({ status: 400, error: "This endpoint's maximum context length is 262144 tokens. However, you requested about 900000 tokens.", items: [] }));
  expect(await box({ M, A, B: M, H: edited }).run()).toMatchObject({ kind: "rated", rating: "different", change: expect.stringContaining("more than the checker's model can hold") });
  const reason = "r".repeat(2_000);
  reset(() => answer({ rating: "same_intent", reason }));
  expect(await box({ M, A, B: M, H: edited }).run()).toMatchObject({ kind: "rated", reason });
});
