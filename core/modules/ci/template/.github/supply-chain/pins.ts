#!/usr/bin/env node
// Everything outside package-lock.json is pinned, and nothing newly pinned is under 7 days old (the owner's rule).
// Lockfiles are npm-age.ts's. No dependencies, Node 22+; a byte-identical copy is in the app CI template.
//   node pins.ts <base-ref> <head-ref>      (GITHUB_TOKEN, when set, for the GitHub API)
//
// Pinned (checked over the whole tree at head):
//   Dockerfiles   `# syntax=`, FROM and COPY --from images by digest (build stages, `scratch` and FROM ${ARG} aside);
//   compose       every `image:` by digest, unless its service has a `build:`;
//   modules       modules/<name>/module.yaml: every `services.run.<service>.image` by digest (a `build:` service is this
//                 repository's own image, and the agent-level `image:` lines name a computer image: neither is a pin);
//   workflows     (and .github/actions/*/action.yml) every `uses:` by a 40-character commit SHA with its tag in a comment (`# v1.2.3`), local ./ aside;
//   commands      (Dockerfile RUN, *.sh, workflow lines) `npm i -g` and `npx -y` at an exact version, `pip install`
//                 at `==`, no `curl | sh`. Distro packages installed unpinned ride on the base image's digest.
//   apt pins      `apt install pkg=version` declares where it is dated from, on the line(s) above the command that installs it:
//                 `# apt-source: debian bookworm` (the distro's own pockets) or
//                 `# apt-source: https://repo.example/apt stable main` (a repository: url, suite, component), repeated for
//                 more. A pin with no declaration fails with the line to add; an unpinned install in a command that declares
//                 a repository fails too.
// Dated (only pins a change adds or alters, against the base): images, actions, npm, PyPI, apt pins, GitHub release
// downloads and tag archives, and digest-pinned image strings in code. Each must be 7+ days old or be a security exception in
// .github/supply-chain-exceptions.yaml read from the head, so a fix and its exception land in one PR and the code review
// covers both (`ecosystem` docker, github-action, npm, pypi, apt or github-release; `package`, `version`, `advisory`,
// `reason`). A pin that can't be dated (a registry with no push record, a lookup error, an apt pin no declared
// source lists) is a printed warning, not a failure (the gates fail open); a pin the registry contradicts (an action's tag is another commit) fails.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DAY, errText, fetchError, fetchRetry, parseImage, publishedAt, readExceptions } from "./best-version.ts";
import type { Exception } from "./best-version.ts";

export interface Pin { kind: string; name: string; package: string; version?: string; digest?: string; sha?: string; at: string; sources?: string[]; release?: string }
// What the `# apt-source:` lines above the next apt install hold: `sources` are the repositories (`url suite component`) its
// pins are dated from, in order; `repo` is whether a third-party repository is among them (an unpinned install beside it is a problem).
// `hint` is the declaration a pin without one is told to add; `apt` collects the file's declaration problems (see `scanFile`).
// `added` is whether an earlier command of the stage (or file) wrote a repository: it outlives the install that reads it.
interface State { sources: string[]; repo: boolean; added: boolean; hint: string; apt: string[] }
const emptyState = (apt: string[], hint = suggestion()): State => ({ sources: [], repo: false, added: false, hint, apt });

const DOCKERFILE = /(^|\/)(Dockerfile|Containerfile)[^/]*$|\.dockerfile$/i;
const COMPOSE = /(^|\/)(docker-)?compose[^/]*\.ya?ml$/;
// A workflow, or a local composite action one runs (`uses: ./.github/actions/<name>`): both pin every `uses:`.
const WORKFLOW = /(^|\/)\.github\/(workflows\/[^/]+|actions\/[^/]+\/action)\.ya?ml$/;
const SHELL = /\.sh$/;
const CODE = /\.(m?js|ts)$/;
const MODULE = /^modules\/[^/]+\/module\.yaml$/;
const SKIP = /(^|\/)(node_modules|test\/fixtures)\//;
const DIGEST = /@sha256:[0-9a-f]{64}$/;
// The release's own repositories, tried after any the file adds: where a pinned distro package (fail2ban=…) is dated.
// A suite deb.debian.org no longer carries (`DEBIAN_ARCHIVE`) is read from archive.debian.org instead.
// Debian's point releases fold some fixes into the release suite, while the rest live in its -updates pocket and in the
// -security pocket (served from debian-security, which best-version.ts reads for that suite name); both publish their
// amd64 index as Packages.xz only, decoded with the system `xz`. A release with no such pocket (sid) has no index there,
// and the pin then warns as undated.
const DEBIAN_ARCHIVE = new Set(["buster", "stretch", "jessie"]);
const distroSources = (r: string, distro = "ubuntu") => distro === "debian"
  ? DEBIAN_ARCHIVE.has(r)
    // A suite deb.debian.org has stopped serving lives on at the archive only, and its -security pocket is reached
    // under `${suite}/updates`. Reading the archive is what lets a buster pin still be dated rather than merely undated.
    ? [`http://archive.debian.org/debian ${r} main`, `http://archive.debian.org/debian ${r}-updates main`, `http://archive.debian.org/debian-security ${r}/updates main`]
    : [`http://deb.debian.org/debian ${r} main`, `http://deb.debian.org/debian ${r}-updates main`, `http://deb.debian.org/debian ${r}-security main`]
  // An interim release leaves archive.ubuntu.com for old-releases once it is retired, so both hosts are named: the
  // archive first, then the retirement host, which answers 404 for a suite it does not hold (dateApt skips those).
  : [`${r}-updates main`, `${r}-updates universe`, `${r}-security main`, `${r}-security universe`, `${r} main`, `${r} universe`]
      .flatMap((s) => [`http://archive.ubuntu.com/ubuntu ${s}`, `http://old-releases.ubuntu.com/ubuntu ${s}`]);

// The distro and codename a Dockerfile FROM installs: Docker Hub's debian:<codename> (sid, bookworm, trixie, …) and
// `# apt-source: debian bookworm` is Debian's own pockets for that suite, `# apt-source: https://repo.example/apt stable main`
// a third-party repository (url, suite, component). A declaration that can't be read is an `apt` problem.
const APT_SOURCE = /^\s*#\s*apt-source:\s*(.*?)\s*$/;
function declareSource(text: string, at: string, state: State): void {
  const m = APT_SOURCE.exec(text.split("\n")[0]!);
  if (!m) return;
  const w = m[1]!.split(/\s+/);
  if ((w[0] === "debian" || w[0] === "ubuntu") && w.length === 2) state.sources.push(...distroSources(w[1]!, w[0]));
  else if (/^https?:\/\//.test(w[0]!) && w.length === 3) { state.sources.push(w.join(" ")); state.repo = true; }
  else state.apt.push(`${at}: \`# apt-source: ${m[1]}\` is neither \`<debian|ubuntu> <suite>\` nor \`<repository url> <suite> <component>\``);
}
// A command that writes a repository file or runs add-apt-repository adds a repository, declared or not: an unpinned install
// after it, in the same command, is an apt problem.
const WRITES_REPO = /(?:>>?|\btee\s+(?:-a\s+)?)\s*["']?\/etc\/apt\/sources\.list\.d\//;
const ADD_REPO = /\badd-apt-repository\b(?!\s+(?:-r\b|--remove\b))/;
// The line to add for a Dockerfile stage: its base image's distro when the FROM tag names a suite (`debian:bookworm-slim`,
// `node:24-bookworm`, `ubuntu:noble`), else a template to fill in.
const SUITES: Record<string, string> = { sid: "debian", forky: "debian", trixie: "debian", bookworm: "debian", bullseye: "debian", buster: "debian", resolute: "ubuntu", questing: "ubuntu", plucky: "ubuntu", oracular: "ubuntu", noble: "ubuntu", jammy: "ubuntu", focal: "ubuntu" };
const suggestion = (from?: string) => {
  const suite = from?.split(/[:@-]/).find((p) => SUITES[p]);
  return `# apt-source: ${suite ? `${SUITES[suite]} ${suite}` : "<debian|ubuntu> <suite>"}`;
};
export const wanted = (path: string) => !SKIP.test(path) && (DOCKERFILE.test(path) || COMPOSE.test(path) || WORKFLOW.test(path) || SHELL.test(path) || CODE.test(path) || MODULE.test(path));

// The delimiter of the first here-document a line opens, with quoted text as data: `echo 'a << b'` opens none, and
// `<<'EOF'` names EOF. `<<<` is a here-string, not a here-document, and so is `<<` with no word after it (a redirection of
// both streams as in `cat <<<`), arithmetic (`x=$((1 << 2))`) and a `#` comment (`# cat <<EOF`), which merely print text.
function heredocOf(line: string): { strip: boolean; word: string } | undefined {
  const quoted: string[] = [];
  // A `#` at a word's start begins a comment (not `a#b`), and a single-quoted string holds neither a comment nor an
  // operator, so a line ending in one is still lost.
  const masked = line
    .replace(/'([^']*)'/g, (_m: string, q: string) => `\uE000${quoted.push(q) - 1}\uE001`)
    .replace(/(^|\s)#.*$/, "");
  // Arithmetic: `$(( … ))` is an expression, and `<<` there shifts rather than redirecting.
  const code = masked.replace(/\$?\(\([^()]*\)\)/g, " ");
  for (const m of code.matchAll(/(?<!<)<<(-?)\s*(?:\uE000(\d+)\uE001|([A-Za-z_][\w]*))/g)) {
    const word = m[2] !== undefined ? quoted[Number(m[2])]! : m[3]!;
    if (/^[A-Za-z_][\w]*$/.test(word)) return { strip: m[1] === "-", word };
  }
  return undefined;
}

// Logical lines: backslash continuations joined, with the first line's number. A here-document's body is kept with the
// line that opens it (after a `\n`) — it is what a `tee … <<EOF` or `cat > … <<EOF` writes to a source file — and runs to
// its delimiter's line, honouring `<<-`'s leading tabs and a quoted delimiter (`<<'EOF'`).
function logical(text: string) {
  const out: { n: number; text: string }[] = [];
  const lines = text.split("\n");
  let buf = "", start = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!buf) start = i + 1;
    const body = !/\\\s*$/.test(l) ? heredocOf(l) : undefined;
    if (body) {
      let j = i + 1;
      while (j < lines.length && (body.strip ? lines[j]!.replace(/^\t+/, "") : lines[j]!) !== body.word) j++;
      // `<<-` strips leading tabs from the body as well as the terminator, so its fields start at the line's beginning.
      const kept = body.strip ? lines.slice(i + 1, j).map((x) => x.replace(/^\t+/, "")) : lines.slice(i + 1, j);
      out.push({ n: start, text: buf + l + "\n" + kept.join("\n") });
      buf = "";
      i = j;
      continue;
    }
    if (/\\\s*$/.test(l)) buf += l.replace(/\\\s*$/, " ");
    else { out.push({ n: start, text: buf + l }); buf = ""; }
  }
  return out;
}

const imagePin = (ref: string, at: string): Pin => {
  const { tag, digest } = parseImage(ref);
  return { kind: "docker", name: ref.split("@")[0]!, package: ref.split("@")[0]!.replace(/:[^:/]*$/, ""), version: tag, digest, at };
};
const strip = (s: string) => s.replace(/^["']|["']$/g, "");
const words = (s: string) => s.trim().split(/\s+/).map(strip).filter(Boolean);
// A command's own words, with quoted text blanked: `echo '… rm /etc/apt/sources.list.d/x'` prints a message, it does
// not remove anything.
const unquoted = (s: string) => s.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
/**
 * One line's npm, npx, pip and apt commands and its release downloads. An apt pin is dated from the `# apt-source:`
 * declarations directly above its command; one with none is a problem, and an unpinned install in a command that
 * declares or adds a repository is too. Distro packages installed unpinned ride on the base image's digest.
 */
function commands(text: string, at: string, state: State, pins: Pin[], problems: string[]): void {
  // The line's commands (a here-document's body is content, not commands).
  const nl = text.indexOf("\n");
  const cmd = (nl < 0 ? text : text.slice(0, nl)).replace(/(^|\s)#.*$/, "");
  const body = nl < 0 ? undefined : text.slice(nl + 1);
  // When the command runs a shell and feeds it a here-document, the body is shell code: it is checked as its own lines.
  if (body !== undefined && /(?:^|[\s;&|])(?:sudo\s+)?(?:ba|z|da)?sh(?:\s|$)/.test(unquoted(cmd))) {
    for (const { text: line } of logical(body)) { declareSource(line, at, state); if (line.trim()) commands(line, at, state, pins, problems); }
  }
  if (/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(\S*\/)?(ba|z|da)?sh\b/.test(cmd)) problems.push(`${at}: piping a download into a shell installs whatever is served: download a pinned version and check its sha256`);
  for (const m of cmd.matchAll(/\bnpm\s+(?:i|install|add)\s+([^;&|]*)/g)) {
    const args = words(m[1]!);
    if (!args.some((a) => a === "-g" || a === "--global")) continue;
    for (const a of args.filter((x) => !x.startsWith("-"))) {
      const p = /^(@?[^@\s]+)@(\d+\.\d+\.\d+\S*)$/.exec(a);
      if (!p) problems.push(`${at}: npm -g ${a} is not at an exact version (name@1.2.3)`);
      else pins.push({ kind: "npm", name: p[1]!, package: p[1]!, version: p[2], at });
    }
  }
  for (const m of cmd.matchAll(/\bnpx\s+([^;&|]*)/g)) {
    const args = words(m[1]!);
    if (!args.some((a) => a === "-y" || a === "--yes")) continue; // without --yes npx runs the project's own (lockfiled) bin
    const a = args.find((x) => !x.startsWith("-"));
    const p = /^(@?[^@\s]+)@(\d+\.\d+\.\d+\S*)$/.exec(a || "");
    if (!p) problems.push(`${at}: npx -y ${a} is not at an exact version (name@1.2.3)`);
    else pins.push({ kind: "npm", name: p[1]!, package: p[1]!, version: p[2], at });
  }
  for (const m of cmd.matchAll(/\bpip3?"?\s+install\s+([^;&|]*)/g)) {
    const args = words(m[1]!);
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "-r" || a === "-c" || a === "-e" || a === "--requirement" || a === "--constraint") { i++; continue; }
      if (a.startsWith("-") || a.startsWith(".") || a.startsWith("/") || a.startsWith("$")) continue;
      const p = /^([A-Za-z0-9_.\-[\]]+)==([^\s,;]+)$/.exec(a);
      if (!p) problems.push(`${at}: pip install ${a} is not at an exact version (name==1.2.3)`);
      else pins.push({ kind: "pypi", name: p[1]!.replace(/\[.*\]$/, ""), package: p[1]!.replace(/\[.*\]$/, ""), version: p[2], at });
    }
  }
  let installs = false;
  // The argument list runs to the next `&`/`|`/`;`, but `2>&1` is a redirect, not the end of the command.
  // (quoted text, blanked in place so offsets agree, is a message, not a command)
  const added = Math.min(WRITES_REPO.exec(cmd)?.index ?? Infinity, ADD_REPO.exec(cmd.replace(/'[^']*'|"[^"]*"/g, (q) => " ".repeat(q.length)))?.index ?? Infinity);
  for (const m of cmd.replace(/\d*>&\d+/g, (d) => " ".repeat(d.length)).matchAll(/\bapt(?:-get)?\s+(?:-\S+\s+)*install\s+([^;&|]*)/g)) {
    // A redirect is its own token (`> /dev/null`, `2>&1`), and one glued to the last argument is still one, but the
    // digits of `pkg=1.2.3>/dev/null` belong to the version, not to a file descriptor.
    const args = words(m[1]!
      .replace(/(?:^|[\s;&|(])\d*(?:>>?|<<?)\s*(&?\d+|"[^"]*"|'[^']*'|\S+)/g, " ")
      .replace(/(?:>>?|<<?)\s*(&?\d+|"[^"]*"|'[^']*'|\S+)/g, " "));
    let undeclared = false;
    installs = true;
    for (const a of args.filter((x) => !x.startsWith("-") && !x.startsWith("./") && !x.startsWith("/") && !x.startsWith("$"))) {
      const [pkg = "", ver] = a.split("=");
      if (!ver) { if (state.repo || state.added || m.index! > added) state.apt.push(`${at}: apt install ${pkg} after an apt repository is declared or added: pin it (${pkg}=<version>) or install it before the repository`); }
      else if (!state.sources.length) {
        // One report per line: every pin on it needs the same declaration.
        if (!undeclared) state.apt.push(`${at}: apt pin ${pkg}=${ver} declares no source: add a line above it, \`${state.hint}\` (its distro's own pockets) or \`# apt-source: <repository url> <suite> <component>\``);
        undeclared = true;
      }
      else pins.push({ kind: "apt", name: pkg, package: pkg, version: ver, sources: [...state.sources], at });
    }
  }
  // The declarations belong to the install they sit above.
  if (installs) { state.sources = []; state.repo = false; }
  if (added !== Infinity) state.added = true;
  if (/\brm\b[^;&|]*\/etc\/apt\/sources\.list\.d\/|add-apt-repository\s+(?:-r\b|--remove\b)/.test(cmd)) state.added = false;
  for (const m of cmd.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/([^/\s"'$]+)\//g)) {
    pins.push({ kind: "github-release", name: m[1]!, package: m[1]!, version: m[2], at });
  }
  // A tag archive is the same release pin in another form: `github.com/<owner>/<repo>/archive/refs/tags/<tag>.tar.gz`.
  for (const m of cmd.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/archive\/refs\/tags\/([^/\s"'$;&|)]+?)\.(?:tar\.gz|zip)/g)) {
    pins.push({ kind: "github-release", name: m[1]!, package: m[1]!, version: m[2]!, at });
  }
}

/**
 * A service's `image:` and `build:` as the manifest declares them; `imageLine` is where the `image` key was written (so a
 * value the walk can't read is reported, never dropped), and `nested` is the line of a value that is not a scalar.
 */
interface ServiceDecl { image?: { ref: string; line: number }; imageLine?: number; build: boolean; nested?: number }

/**
 * modules/<name>/module.yaml's `services.run`, each service's `image:` and `build:` as the compiler reads them, in the order
 * the file first names the service. A small indentation-aware walk of the one key path, not a YAML parser (this file takes
 * no dependencies), and the one place both supply-chain checks read it: a quoted key is the same key, a `>-`/`|` block
 * scalar or a plain scalar continued on the next, more-indented line is the value, a trailing comment is dropped, and a
 * `build:` with nothing after it (or only a comment) is YAML null. A flow-style `services`/`run`/service map is reported
 * (`flow`, its line): it would hide an image from the check.
 */
export function moduleServices(text: string): { services: Map<string, ServiceDecl>; flow?: number } {
  const services = new Map<string, ServiceDecl>();
  const stack: { indent: number; key: string }[] = [];
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  let flow: number | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(#.*)?$/.test(line)) continue;
    // A key line only: a list item, a directive or anything else is not part of a service declaration's keys. A key may be
    // quoted (`"primer-db":`, as YAML allows and the compiler reads): the quotes are dropped, never the key.
    const m = /^(\s*)(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_.-]+)):(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const indent = m[1]!.length, key = m[2] ?? m[3] ?? m[4]!, raw = m[5], lineNo = i + 1;
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    stack.push({ indent, key });
    const keys = stack.map((s) => s.key);
    const under = keys.length === 4 && keys[0] === "services" && keys[1] === "run";
    // `services: {…}`, `run: {…}` and a service `db: {image: …}` are flow maps: their images are past this walk.
    if (/^[{[\[]/.test(raw ?? "") && keys[0] === "services" && (keys.length === 1 || (keys.length === 2 && keys[1] === "run") || (keys.length === 3 && keys[1] === "run"))) flow ??= lineNo;
    // A plain scalar's text: a trailing comment dropped (a `#` at the start or after whitespace), as YAML reads it.
    let value = raw === undefined ? undefined : (raw.trim().startsWith("#") ? "" : raw.replace(/\s#.*$/, "").trim());
    let nested = 0;
    // A leaf key's value may be a block scalar (`>-`, `|`, `|2`) or a plain scalar continued on the next, more-indented
    // line (`image:\n  postgres:17@sha256:…`): those lines, folded to one string, are the value. A line that is itself a
    // key, a list item or a flow map under `image` is a nested value, which the schema forbids: it is reported, never read.
    if (under && (key === "image" || key === "build")) {
      const block = raw !== undefined && /^[>|][+-]?\d*$/.test(raw.trim());
      if (block || value === undefined || value === "") {
        const body: string[] = [];
        let j = i + 1;
        for (; j < lines.length; j++) {
          const l = lines[j]!, t = l.trim();
          // A blank or comment-only line is not the end of the value: YAML skips a comment there, a plain scalar continues
          // after a blank line, and a block scalar keeps the blank line. The value is the first line after them.
          if (t === "" || t.startsWith("#")) { if (block || body.length) body.push(l); continue; }
          if (l.search(/\S/) <= indent) break;
          if (!block && /^(?:[-[{|>]|(?:[A-Za-z0-9_.-]+|"[^"]*"|'[^']*'):(?:\s|$))/.test(t)) { nested = j + 1; break; }
          body.push(l);
        }
        if (block || body.some((l) => l.trim() !== "")) value = body.join(" ").trim();
        i = j - 1; // the value's lines are not keys of their own
      }
    }
    if (keys.length === 3 && keys[0] === "services" && keys[1] === "run") {
      if (!services.has(key)) services.set(key, { build: false });
    } else if (under) {
      const svc = services.get(keys[2]!);
      if (!svc) continue;
      // The compiler's `build != null`: `build:` with nothing after it (or only a comment) is YAML null, so the service
      // names an image after all.
      if (key === "build") svc.build = value !== undefined && !/^(?:~|null)?$/i.test(value.trim());
      if (key === "image") {
        if (nested) { svc.nested = nested; continue; }
        // A plain scalar's ref: quotes dropped. A ref never holds whitespace, so its first token is the whole of it. A ref
        // the walk cannot read as one (a `$`-interpolated one, an anchor) is still kept: modulePins reports it rather than
        // letting an image the check cannot read go unmentioned.
        const ref = value === undefined ? undefined : /^["']?([^\s"'#]+)/.exec(value)?.[1];
        if (!svc.image) { svc.imageLine = lineNo; if (ref) svc.image = { ref, line: lineNo }; }
      }
    }
  }
  return { services, flow };
}

/**
 * modules/<name>/module.yaml: each service's `image:` under `services.run` is a registry pin, by digest like a compose
 * service's (a `build:` service is this repository's own image, and the agent-level `image:` lines name a computer image:
 * neither is one).
 */
function modulePins(path: string, text: string): { pins: Pin[]; problems: string[] } {
  const { services, flow } = moduleServices(text);
  const pins: Pin[] = [], problems: string[] = [];
  const at = (n: number) => `${path}:${n}`;
  if (flow) problems.push(`${at(flow)}: services is written as a flow map; only the block form's service images can be checked`);
  for (const { image, imageLine, build, nested } of services.values()) {
    if (nested) { problems.push(`${at(nested)}: image is a nested value, not a plain reference`); continue; }
    if (build || (!image && imageLine === undefined)) continue;
    // An `image:` the walk read nothing from is reported: the schema wants a plain string, and a value this check cannot
    // read must never pass for a service that names no image.
    if (!image) { problems.push(`${at(imageLine!)}: image has no value; only a plain reference can be checked`); continue; }
    if (image.ref.includes("$")) { problems.push(`${at(image.line)}: image ${image.ref} is not a plain reference (name:tag@sha256:…)`); continue; }
    DIGEST.test(image.ref) ? pins.push(imagePin(image.ref, at(image.line))) : problems.push(`${at(image.line)}: image ${image.ref} has no digest (name:tag@sha256:…)`);
  }
  return { pins, problems };
}

/**
 * One file's pins and its unpinned problems. `apt` are the apt problems (a pin that declares no source, a declaration that can't be
 * read, an unpinned install beside a repository): CI fails on them, while a module's image build (which also runs this) judges
 * digests, not apt sources.
 */
export function scanFile(path: string, text: string): { pins: Pin[]; problems: string[]; apt: string[] } {
  // A download whose tag names a variable the file sets on a line of its own (`V=1.2.3` ... `releases/download/v$V/`) is the pin of that value.
  const vars = new Map([...text.matchAll(/^([A-Z][A-Z0-9_]*)=([\w.-]+)$/gm)].map((m) => [m[1]!, m[2]!]));
  if (vars.size) text = text.replace(/((?:releases\/download|archive\/refs\/tags)\/)([^/\s"']+)/g, (_, dir: string, tag: string) => dir + tag.replace(/\$\{?([A-Z][A-Z0-9_]*)\}?/g, (v, k: string) => vars.get(k) ?? v));
  if (MODULE.test(path)) return { ...modulePins(path, text), apt: [] };
  const pins: Pin[] = [], problems: string[] = [];
  const apt: string[] = [];
  let state: State = emptyState(apt);
  const at = (n: number) => `${path}:${n}`;
  if (DOCKERFILE.test(path)) {
    const stages = new Set(["scratch"]);
    const syntax = /^#\s*syntax\s*=\s*(\S+)/m.exec(text);
    if (syntax) DIGEST.test(syntax[1]!) ? pins.push(imagePin(syntax[1]!, at(1))) : problems.push(`${at(1)}: # syntax=${syntax[1]} has no digest`);
    for (const { n, text: l } of logical(text)) {
      const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(l);
      const copyFrom = /^\s*COPY\s+((?:--\S+\s+)*)/i.exec(l)?.[1]?.match(/--from=(\S+)/i)?.[1];
      const ref = from?.[1] ?? copyFrom;
      if (ref && !ref.includes("$") && !stages.has(ref.toLowerCase()) && (from || /[:/]/.test(ref))) {
        DIGEST.test(ref) ? pins.push(imagePin(ref, at(n))) : problems.push(`${at(n)}: image ${ref} has no digest (name:tag@sha256:…)`);
      }
      if (from) {
        state = emptyState(apt, suggestion(from[1]));
        if (from[2]) stages.add(from[2].toLowerCase());
      }
      declareSource(l, at(n), state);
      if (/^\s*RUN\s/i.test(l)) commands(l, at(n), state, pins, problems);
    }
  } else if (COMPOSE.test(path) || WORKFLOW.test(path)) {
    const lines = text.split("\n");
    // A compose service is a 2-space-indented key; its block runs to the next one.
    const blockOf = (i: number) => { let s = i; while (s > 0 && !/^ {2}[\w.-]+:\s*$/.test(lines[s]!)) s--; let e = i + 1; while (e < lines.length && !/^ {2}[\w.-]+:\s*$/.test(lines[e]!) && !/^\S/.test(lines[e]!)) e++; return lines.slice(s, e); };
    lines.forEach((l, i) => {
      const img = /^\s*-?\s*(?:image|container):\s*["']?([^\s"'#]+)/.exec(l);
      if (img && !img[1]!.includes("$")) {
        if (COMPOSE.test(path) && blockOf(i).some((b) => /^\s+build:/.test(b))) return;
        DIGEST.test(img[1]!) ? pins.push(imagePin(img[1]!, at(i + 1))) : problems.push(`${at(i + 1)}: image ${img[1]} has no digest (name:tag@sha256:…)`);
      }
      const uses = WORKFLOW.test(path) && /^\s*-?\s*uses:\s*["']?([^\s"'#]+)["']?\s*(?:#\s*(\S+))?/.exec(l);
      if (uses && !uses[1]!.startsWith("./")) {
        if (uses[1]!.startsWith("docker://")) {
          const ref = uses[1]!.slice(9);
          DIGEST.test(ref) ? pins.push(imagePin(ref, at(i + 1))) : problems.push(`${at(i + 1)}: ${uses[1]} has no digest`);
        } else {
          const [action = "", ref] = uses[1]!.split("@");
          if (!/^[0-9a-f]{40}$/.test(ref || "")) problems.push(`${at(i + 1)}: ${uses[1]} is not pinned to a commit SHA`);
          else if (!uses[2]) problems.push(`${at(i + 1)}: ${uses[1]} has no version comment (# v1.2.3)`);
          else pins.push({ kind: "github-action", name: action.split("/").slice(0, 2).join("/"), package: action.split("/").slice(0, 2).join("/"), version: uses[2], sha: ref, at: at(i + 1) });
        }
      }
    });
  }
  if (SHELL.test(path)) {
    for (const { n, text: l } of logical(text)) { declareSource(l, at(n), state); commands(l, at(n), state, pins, problems); }
  } else if (WORKFLOW.test(path)) {
    // A workflow's lines one by one (a `run:` block is indented YAML, so no here-document delimiter matches), joined across
    // `\` continuations. A job is a fresh runner: a repository added in one step is not a later job's.
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      let l = lines[i]!;
      const n = i + 1;
      while (/\\\s*$/.test(l) && i + 1 < lines.length) l = l.replace(/\\\s*$/, " ") + lines[++i]!.trim();
      declareSource(l, at(n), state);
      commands(l, at(n), state, pins, problems);
      if (/^\s{0,4}[\w-]+:\s*$/.test(l)) state.added = false;
    }
  }
  if (SHELL.test(path) || CODE.test(path)) {
    // Digest-pinned images named in scripts and code (e.g. a scanner or renderer image): dated when they change.
    text.split("\n").forEach((l, i) => {
      for (const m of l.matchAll(/([a-z0-9][\w.\/-]*:[\w.-]+@sha256:[0-9a-f]{64})/g)) pins.push(imagePin(m[1]!, at(i + 1)));
    });
  }
  return { pins, problems, apt };
}
// An apt pin's sources are part of it: the same version from another repository is dated again.
const key = (p: Pin) => JSON.stringify([p.kind, p.name, p.version, p.digest, p.sha, p.release, p.sources]);
// A declared apt source is the distro's own only on these hosts: every other `# apt-source:` URL is a third-party registry.
const DISTRO_APT_HOSTS = new Set(["archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com", "old-releases.ubuntu.com", "deb.debian.org", "security.debian.org", "archive.debian.org"]);
const sourceHost = (source: string): string | undefined => {
  try { return new URL(source.split(/\s+/)[0]!).hostname.toLowerCase(); } catch { return undefined; }
};
/** A source-exceptions record approval of exactly this package and declared source. */
const sourceApproved = (p: Pin, source: string, exceptions: Exception[]): boolean =>
  exceptions.some((e) => e.ecosystem === "apt" && e.package === p.package && e.to === source && e.approved_by === "owner");
/** Why a declared source is not acceptable: an unreadable URL, or a third-party repository with no base-branch record. */
const sourceProblem = (p: Pin, source: string, exceptions: Exception[]): string | undefined => {
  const host = sourceHost(source);
  if (host === undefined) return `${p.at}: \`# apt-source: ${source}\` is not a valid repository URL`;
  if (DISTRO_APT_HOSTS.has(host) || sourceApproved(p, source, exceptions)) return undefined;
  return `${p.at}: ${p.name}${p.version ? ` ${p.version}` : ""} is a new or changed pin from a third-party apt source (${source}): add \`- { ecosystem: apt, package: ${p.name}, to: "${source}", approved_by: owner }\` to .github/supply-chain-source-exceptions.yaml on the base branch first`;
};
// An advisory exception covers the pin's ecosystem/package/version and advisory; its digest or sha, when given, scopes it
// to that exact image build.
const exceptionFor = (p: Pin, exceptions: Exception[]) => exceptions.find((e) => e.ecosystem === p.kind && e.package === p.package && e.version === p.version && e.advisory
  && (e.digest === undefined || e.digest === p.digest) && (e.sha === undefined || e.sha === p.sha));
// An owner-approved one (`owner: approved`, no advisory) covers a pin only while today < expires, at most 14 days out, and
// only the exact pin: its digest or sha when the pin has one (as npm-age.ts's, for any ecosystem here).
const ownerApproved = (p: Pin, exceptions: Exception[], now: number) => exceptions.some((e) => e.ecosystem === p.kind && e.package === p.package && e.version === p.version && e.owner === "approved"
  && now < Date.parse(e.expires!) && Date.parse(e.expires!) - now <= 14 * DAY && e.digest === p.digest && e.sha === p.sha);

/** Date each new or changed pin; the problems, one line each. `date(pin)` returns {published, via} or throws (then `warn`s). */
export async function checkAges({ pins, basePins = [], exceptions = [], sourceExceptions = [], date = datePin, now = Date.now(), warn = console.warn }: { pins: Pin[]; basePins?: Pin[]; exceptions?: Exception[]; sourceExceptions?: Exception[]; date?: (p: Pin) => Promise<{ published: string; via: string }>; now?: number; warn?: (line: string) => void }): Promise<string[]> {
  const old = new Set(basePins.map(key));
  const seen = new Set<string>();
  // A pin occurrence is the base's own while its file has no more instances of that pin than the base does: lines inserted
  // above it change only the line in `at`, while an added install of the same pin raises the count and is checked.
  const fileOf = (p: Pin) => p.at.replace(/:\d+$/, "");
  const group = (p: Pin) => `${fileOf(p)}\n${key(p)}`;
  const baseCount = new Map<string, number>();
  for (const b of basePins) baseCount.set(group(b), (baseCount.get(group(b)) ?? 0) + 1);
  const headCount = new Map<string, number>();
  const problems: string[] = [];
  for (const p of pins) {
    const g = group(p);
    const occurrence = (headCount.get(g) ?? 0) + 1;
    headCount.set(g, occurrence);
    // A new or changed apt pin from a third-party repository is a source change: its record must already be on the base branch, never this PR's.
    if (p.kind === "apt" && occurrence > (baseCount.get(g) ?? 0)) {
      for (const source of p.sources ?? []) {
        const problem = sourceProblem(p, source, sourceExceptions);
        if (problem) problems.push(problem);
      }
    }
    if (old.has(key(p)) || seen.has(key(p))) continue;
    seen.add(key(p));
    const label = `${p.at}: ${p.name}${p.version && p.kind !== "docker" ? ` ${p.version}` : ""}${p.digest ? `@${p.digest.slice(0, 19)}…` : ""}${p.release ? ` (${p.release})` : ""}`;
    try {
      const { published, via } = await date(p);
      const age = now - Date.parse(published);
      if (age >= 7 * DAY) continue;
      if (exceptionFor(p, exceptions) || ownerApproved(p, exceptions, now)) continue;
      problems.push(`${label} was published ${(age / DAY).toFixed(1)} days ago (${via}, under 7): use an older version (best-version.ts), or add a security exception`);
    } catch (e) {
      // Only a pin that can't be dated is let through; one the registry contradicts (an action's tag is another commit) fails.
      if (fetchError(e).mismatch) { problems.push(`${label}: ${errText(e)}`); continue; }
      warn(`warning: ${label}: could not be dated, not checked: ${errText(e)}`);
    }
  }
  return problems;
}

async function datePin(p: Pin) {
  if (p.kind === "docker") return publishedAt("docker", p.name, { digest: p.digest });
  if (p.kind === "apt") return dateApt(p);
  return publishedAt(p.kind, p.name, { version: p.version, sha: p.sha });
}

/**
 * An apt pin, from the repositories it declares in order: a source is passed over only when it was read and doesn't list
 * the version (or has no index for the suite); any other error (a 403, a repository that can't be read) fails.
 */
export async function dateApt(p: Pin, lookup: typeof publishedAt = publishedAt) {
  for (const source of p.sources!) {
    try {
      return await lookup("apt", p.name, { version: p.version, source });
    } catch (e) {
      // A 404 index is a suite the host doesn't carry; a 403 or any other failure is an unreadable source, which fails.
      const err = fetchError(e);
      if (!err.notListed && !(err.noIndex && err.status === 404)) throw e;
    }
  }
  throw new Error(`${p.name}=${p.version}: no declared apt source lists it`);
}

const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 1 << 28 });
/** The text of each path at `ref`, from one `git cat-file --batch` (a git process per file takes ~15 s over this tree, twice). */
function showAll(ref: string, paths: string[], cwd?: string): string[] {
  const out = execFileSync("git", ["cat-file", "--batch", "-z"], { cwd, input: paths.map((p) => `${ref}:${p}\0`).join(""), maxBuffer: 1 << 29 });
  const texts: string[] = [];
  let at = 0;
  for (const path of paths) {
    const nl = out.indexOf(10, at);
    const [, type, size] = out.toString("latin1", at, nl).split(" ");
    if (type !== "blob") throw new Error(`${ref}:${path} is not a readable file`);
    texts.push(out.toString("utf8", nl + 1, nl + 1 + Number(size)));
    at = nl + 2 + Number(size);
  }
  return texts;
}

export function scanRef(ref: string, cwd?: string) {
  const pins: Pin[] = [], problems: string[] = [];
  const paths = execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", ref], { cwd, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(wanted);
  const texts = showAll(ref, paths, cwd);
  for (const [i, path] of paths.entries()) {
    const text = texts[i]!;
    if (CODE.test(path) && !text.includes("@sha256:")) continue;
    const r = scanFile(path, text);
    pins.push(...r.pins);
    problems.push(...r.problems, ...r.apt);
  }
  return { pins, problems };
}

async function main() {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) throw new Error("usage: pins.ts <base-ref> <head-ref>");
  const now = scanRef(head);
  let exText = "";
  try { exText = git("show", `${head}:.github/supply-chain-exceptions.yaml`); } catch { /* ignore: none yet */ }
  // Source records are read from the base: a PR may only use an approval that landed before it, never record its own.
  let srcText = "";
  try { srcText = git("show", `${base}:.github/supply-chain-source-exceptions.yaml`); } catch { /* ignore: none yet */ }
  const ages = await checkAges({ pins: now.pins, basePins: scanRef(base).pins, exceptions: readExceptions(exText), sourceExceptions: readExceptions(srcText) });
  const problems = [...now.problems, ...ages];
  console.log(`${now.pins.length} pins; ${now.problems.length} unpinned; ${ages.length} too new`);
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
