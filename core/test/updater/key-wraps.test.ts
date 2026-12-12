// The updater's side of the owner's key wraps (docs/design/master-key.md): every step a one-shot of the kernel image, the password
// on stdin from memory and the answer in a root-only file, never argv, a file the password sits in, or stdout.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyWraps, NoKeyWraps, type Exec } from "../../src/updater/index.ts";

const COMPOSE = ["docker", "compose", "-p", "aidenhq", "-f", "/opt/aidenhq/compose.yaml"];

function world(answer: (args: string[], stdin: string | undefined) => unknown) {
  const run = mkdtempSync(join(tmpdir(), "ahq-kw-run-"));
  const calls: { argv: string[]; stdin?: string; files: string[] }[] = [];
  const exec: Exec = async (argv, o = {}) => {
    const out = argv[argv.indexOf("--out") + 1];
    const open = argv.includes("--open") ? argv[argv.indexOf("--open") + 1] : undefined;
    calls.push({ argv, ...(o.stdin !== undefined ? { stdin: o.stdin } : {}), files: readdirSync(join(run, "updater")).map((f) => readFileSync(join(run, "updater", f), "utf8")) });
    if (open && !existsSync(open)) return { code: 1, out: "", err: "no wraps file" };
    if (argv.includes("--out") && out) writeFileSync(out, JSON.stringify(answer(argv, o.stdin)));
    return { code: 0, out: "", err: "" };
  };
  return { run, calls, k: keyWraps(exec, COMPOSE, { run }) };
}

test("a backup's export and enrolment: the password goes on stdin only, and the answer file is gone after", async () => {
  const w = world((args, pw) => (args.includes("--enrol") ? (pw === "the password" ? { stamp: "s", wraps: [{ kind: "password" }] } : { need: "wrong-password" }) : { need: "password" }));
  expect(await w.k.export({})).toEqual({ need: "password" });
  expect(await w.k.export({ password: "the password" })).toEqual({ stamp: "s", wraps: [{ kind: "password" }] });
  expect(await w.k.export({ password: "wrong" })).toEqual({ need: "wrong-password" });
  const enrol = w.calls[1];
  expect(enrol?.argv.slice(0, COMPOSE.length + 5)).toEqual([...COMPOSE, "run", "--rm", "-T", "kernel", "key-wraps"]);
  expect(enrol?.argv).toContain("--enrol");
  expect(enrol?.stdin).toBe("the password");
  for (const c of w.calls) {
    expect(c.argv.join(" ")).not.toContain("the password");
    expect(c.files.join("")).not.toContain("the password");
  }
  expect(readdirSync(join(w.run, "updater"))).toEqual([]);
  // An answer of another shape is refused, never read as wraps.
  const odd = world(() => ({ stamp: 1 }));
  await expect(odd.k.export({})).rejects.toThrow();
  // A release's kernel from before key wraps answers the unknown entry with exit 2: said as such, so backup can do without them.
  const old = keyWraps(async () => ({ code: 2, out: "", err: "usage: aidenhq …" }), COMPOSE, { run: mkdtempSync(join(tmpdir(), "ahq-kw-old-")) });
  await expect(old.export({})).rejects.toBeInstanceOf(NoKeyWraps);
});

test("restore's unwrap: the backup's file is copied for the kernel to read, the secret goes on stdin, and only a wrap comes back", async () => {
  const backup = join(mkdtempSync(join(tmpdir(), "ahq-kw-backup-")), "key-wraps.json");
  writeFileSync(backup, '{"v":1}');
  const w = world((args, secret) => {
    const copy = args[args.indexOf("--open") + 1] ?? "";
    expect(readFileSync(copy, "utf8")).toBe('{"v":1}');
    expect(args[args.indexOf("--dump") + 1]).toBe("a".repeat(64));
    return secret === "CODE" ? { wrap: { kind: "server" } } : {};
  });
  expect(await w.k.open(backup, "a".repeat(64), "CODE")).toEqual({ kind: "server" });
  expect(await w.k.open(backup, "a".repeat(64), "wrong")).toBeUndefined();
  expect(w.calls.every((c) => !c.argv.join(" ").includes("CODE"))).toBe(true);
  // It needs no database: a refused restore starts no service.
  expect(w.calls[0]?.argv).toContain("--no-deps");
  expect(readdirSync(join(w.run, "updater"))).toEqual([]);
  await w.k.server({ kind: "server" });
  expect(w.calls.at(-1)?.argv).toEqual([...COMPOSE, "run", "--rm", "-T", "kernel", "key-wraps", "--server"]);
  expect(w.calls.at(-1)?.stdin).toBe('{"kind":"server"}');
});

test("--password-stdin reads stdin raw to EOF, keeps a newline inside the password, and refuses one too long or not UTF-8", async () => {
  const ask = async (input: Uint8Array | string) => {
    const p = Bun.spawn(["bun", "-e", `import { askSecret } from "${join(import.meta.dir, "../../src/updater/key-wraps.ts")}"; askSecret("password", true).then((s) => process.stdout.write(JSON.stringify(s)), (e) => { process.stderr.write(String(e.message)); process.exit(1); });`], { stdin: typeof input === "string" ? new TextEncoder().encode(input) : input, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return code === 0 ? JSON.parse(out) : `refused: ${err}`;
  };
  expect(await ask("line one\nline two\n")).toBe("line one\nline two\n");
  expect(await ask(" spaced ")).toBe(" spaced ");
  expect(await ask("\ufeffwith a byte-order mark")).toBe("\ufeffwith a byte-order mark");
  expect(await ask("x".repeat(129))).toContain("longer than 128");
  expect(await ask("x".repeat(600))).toContain("longer than 128");
  expect(await ask(new Uint8Array([0xff, 0xfe]))).toContain("refused");
});
