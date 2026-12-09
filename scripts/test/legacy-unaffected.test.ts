// New-core files (core/) must leave today's compile and release images exactly as they were: main stays releasable for
// installed updaters, and a port never edits what the old core reads ([R:core.side-by-side]). One copy of the tree at one
// path is compiled and listed twice, without core/ and with it plus planted new-core files, so the check bites before any
// real port exists. The staged compile writes the same files as the live one (config.next/, compose.modules.next.yaml); files are compared as bytes (base64).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import YAML from "yaml";

const product = join(import.meta.dirname, "../..");
const tmp = mkdtempSync(join(tmpdir(), "legacy-unaffected-"));
const root = join(tmp, "aidenhq");
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const listed = execFileSync("git", ["-C", product, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 64 << 20 })
  .split("\0").filter((f) => f && existsSync(join(product, f)));
const underCore = (f: string) => f === "core" || f.startsWith("core/");

function put(file: string, text?: string) {
  const to = join(root, file);
  mkdirSync(dirname(to), { recursive: true });
  if (text === undefined) copyFileSync(join(product, file), to); else writeFileSync(to, text);
}

/** The fixture instance: the default bundle plus Slack (a module with approved-write kinds). */
const instance = join(tmp, "instance");
const secrets = join(tmp, "secrets");
// The compiler's remote-source cache: empty and private, so a compile that tried to fetch would show here.
const sources = join(tmp, "sources");
function instanceDir() {
  const market = JSON.parse(readFileSync(join(product, "modules/marketplace.json"), "utf8"));
  mkdirSync(join(instance, "agents"), { recursive: true });
  // The front door the default bundle compiles reads its tunnel credentials from the secrets dir (a staged compile only reads it).
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "cloudflared_credentials.json"), "{}");
  writeFileSync(join(instance, "instance.yaml"), YAML.stringify({
    product: "0".repeat(40),
    modules: [...market.bundle, "slack"],
    settings: { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com", product_repo: "acme/aidenhq" },
  }));
}

function compiled() {
  rmSync(join(root, "config.next"), { recursive: true, force: true });
  rmSync(join(root, "compose.modules.next.yaml"), { force: true });
  execFileSync("node", ["scripts/compile.ts", "--stage"], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", HOME: tmp, AIDENHQ_INSTANCE_DIR: instance, AIDENHQ_SECRETS_DIR: secrets, AIDENHQ_SOURCES_DIR: sources },
  });
  const out: Record<string, string> = { "compose.modules.next.yaml": readFileSync(join(root, "compose.modules.next.yaml")).toString("base64") };
  for (const f of readdirSync(join(root, "config.next"), { recursive: true, encoding: "utf8" }).sort()) {
    const p = join(root, "config.next", f);
    if (statSync(p).isFile()) out[`config.next/${f}`] = readFileSync(p).toString("base64");
  }
  assert.deepEqual(existsSync(sources) ? readdirSync(sources) : [], [], "the fixture compile reads no remote source");
  return out;
}

interface Chain { name: string; context: string; dockerfile?: string; contexts?: Record<string, string> }
/** Every build chain's contexts, checkout-relative (the distro's release.yml does the same), as `release-images.ts list` prints them. */
function images() {
  const chains: Chain[][] = JSON.parse(execFileSync("node", ["scripts/release-images.ts", "list", root], { cwd: root, encoding: "utf8" }));
  const rel = (p: string) => relative(root, p) || ".";
  return chains.map((chain) => chain.map((b) => ({ ...b, context: rel(b.context), ...(b.contexts ? { contexts: Object.fromEntries(Object.entries(b.contexts).map(([n, d]) => [n, rel(d)])) } : {}) })));
}

/** A .dockerignore pattern as a regex: `*` and `?` stay inside a path segment, `**` crosses them, `[...]` is a character class, and nothing else is special (braces are literal, as in Docker). */
function dockerPattern(pattern: string) {
  const re = pattern.split(/(\*\*\/|\*\*|\*|\?|\[[^\]]+\])/).map((t) => t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : t === "*" ? "[^/]*" : t === "?" ? "[^/]" : t.startsWith("[") && t.length > 2 ? t.replace(/^\[!/, "[^") : t.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp(`^${re}$`);
}

/** Whether a Docker context's ignore file (BuildKit: `<Dockerfile>.dockerignore`, else the context's `.dockerignore`) drops `path` (relative to the context). */
function ignored(context: string, dockerfile: string | undefined, path: string) {
  const dir = join(root, context);
  const file = [join(dir, `${dockerfile ?? "Dockerfile"}.dockerignore`), join(dir, ".dockerignore")].find((f) => existsSync(f));
  if (!file) return false;
  let drop = false;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    const pattern = (negate ? line.slice(1) : line).replace(/^\/+/, "").replace(/\/+$/, "");
    // A pattern drops a path, or any folder above it.
    const parts = path.split("/");
    const hit = parts.some((_, i) => dockerPattern(pattern).test(parts.slice(0, i + 1).join("/")));
    if (hit) drop = !negate;
  }
  return drop;
}

/** Relative specifiers a source file imports: Bun's scanner (static and dynamic imports, never comments or strings), plus every `import|export ... from` form and `import("...")` by regex, which also covers the type-only ones it omits (`import type`, `import { type X }`, `import("x").T`). */
function importsOf(text: string, loader: "ts" | "tsx" | "js" = "ts") {
  const code = text.replace(/^#!.*/, "");
  const typed = [...code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g)].map((m) => (m[1] ?? m[2])!);
  return [...new Set([...new Bun.Transpiler({ loader }).scanImports(code).map((i) => i.path), ...typed])].filter((p) => /^\.{1,2}\//.test(p));
}

let without: ReturnType<typeof compiled>, withCore: ReturnType<typeof compiled>;
let imagesWithout: ReturnType<typeof images>, imagesWith: ReturnType<typeof images>;
const planted = ["core/planted.ts", "core/modules/slack/manifest.yaml", "core/modules/slack/src/planted.ts"];

beforeAll(() => {
  instanceDir();
  // Without modules/library.json the compile has no default library marketplace to fetch: the comparison stays offline.
  for (const f of listed) if (!underCore(f) && f !== "modules/library.json") put(f);
  // Dependencies installed in the checkout (`bun install` in scripts/): the copy reads the same ones.
  for (const d of ["scripts", "kernel"]) if (existsSync(join(product, d, "node_modules"))) symlinkSync(join(product, d, "node_modules"), join(root, d, "node_modules"));
  if (existsSync(join(product, "node_modules"))) symlinkSync(join(product, "node_modules"), join(root, "node_modules"));
  without = compiled();
  imagesWithout = images();
  for (const f of listed) if (underCore(f)) put(f);
  for (const f of planted.filter((f) => !listed.includes(f))) put(f, f.endsWith(".yaml") ? "protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: slack\n" : "export const planted = 1;\n");
  withCore = compiled();
  imagesWith = images();
}, 120_000);

test("the legacy compile ignores new-core files", () => {
  const kinds = Object.keys(JSON.parse(Buffer.from(without["config.next/kernel/writes.json"]!, "base64").toString("utf8")));
  assert.ok(kinds.some((k) => k.startsWith("slack.")), `the fixture compiles Slack's approved-write kinds (got ${kinds.join(", ")})`);
  assert.deepEqual(Object.keys(withCore), Object.keys(without));
  for (const f of Object.keys(without)) assert.equal(withCore[f], without[f], `${f} changed when core/ was added`);
});

test("release images ignore new-core files", () => {
  assert.deepEqual(imagesWith, imagesWithout);
  const coreFiles = [...new Set([...listed.filter(underCore), ...planted])];
  for (const chain of imagesWith) {
    for (const b of chain) {
      for (const [context, dockerfile] of [[b.context, b.dockerfile] as const, ...Object.values(b.contexts ?? {}).map((d) => [d, undefined] as const)]) {
        const under = context === "." ? coreFiles : coreFiles.filter((f) => f.startsWith(`${context}/`)).map((f) => f.slice(context.length + 1));
        for (const f of under) assert.ok(ignored(context, dockerfile, f), `the ${b.name} image context (${context}) sends ${f}: add core to its dockerignore`);
      }
    }
  }
});

test("no legacy file imports new-core code", () => {
  const bad: string[] = [];
  for (const f of listed.filter((f) => !underCore(f) && /\.(ts|tsx|js|mjs|cjs)$/.test(f))) {
    for (const spec of importsOf(readFileSync(join(product, f), "utf8"), f.endsWith("x") ? "tsx" : /\.[cm]?js$/.test(f) ? "js" : "ts")) {
      if (underCore(relative(product, resolve(product, dirname(f), spec)))) bad.push(`${f} imports ${spec}`);
    }
  }
  assert.deepEqual(bad, []);
  // A comment is not an import; a dynamic import and the type-only forms are. (An import statement spelled inside a string over-reports, which fails loudly.)
  expect(importsOf("// import a from './x.ts'\nimport c from '../core/c.ts';\nawait import('./d.ts');\nimport type { T } from '../core/t.ts';\nimport { type U } from '../core/u.ts';\ntype V = import('../core/v.ts').V;")).toEqual(["../core/c.ts", "./d.ts", "../core/t.ts", "../core/u.ts", "../core/v.ts"]);
  assert.ok(dockerPattern("[c]ore").test("core") && !dockerPattern("{core,x}").test("core"));
});

test("nothing new-core under modules/", () => {
  const bad = listed.filter((f) => f.startsWith("modules/") && /\.ya?ml$/.test(f) && YAML.parse(readFileSync(join(product, f), "utf8"))?.protocol === 2);
  assert.deepEqual(bad, []);
});
