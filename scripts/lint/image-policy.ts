// One security-update policy for the images core ships ([R:safety.supply-chain]): every Dockerfile under core/ that installs OS packages
// takes the distro's security upgrade at build time, behind the one cache hook a rebuild changes (ARG SECURITY_REFRESH: a new value misses the upgrade layer), and carries no
// per-package version pin or floor. Two markers say the rest, so no list lives here: `# no-package-manager: <why>` on a final stage with
// nothing to upgrade (`FROM scratch` needs none), and `# apt-source: <source>`, `# apt-expires: <YYYY-MM-DD>` and `# apt-pins: <packages>` above the one install a distro's no-DSA
// gap forces (the packages it names are the only pins allowed; it fails once the date passes: delete the pin). A third-party repository
// (`# apt-source: <url> <suite> <component>`, added by the same instruction with its own `signed-by=` key) is not the distro's, so its
// `# apt-pins:` packages are pinned with no expiry: the pins check dates each one, and an upgrade after the install keeps them current. The fake images of core/test are test fixtures: never shipped, so exempt.
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { check as test, assert, root } from "./lib.ts";

const core = fileURLToPath(new URL("core/", root));
const rel = (e: Dirent) => `${e.parentPath}/${e.name}`.slice(core.length);
const dockerfiles = readdirSync(core, { recursive: true, withFileTypes: true })
  .filter((e: Dirent) => e.isFile() && /(^|\.)(?:Dockerfile|Containerfile)(?:\.(?!dockerignore$)[\w-]+)?$/.test(e.name))
  .map(rel)
  // The fixture path is matched relative to core, never against the absolute checkout path.
  .filter((f: string) => !/(^|\/)(?:node_modules|test)\//.test(f))
  .sort();
const text = (f: string) => readFileSync(core + f, "utf8").replace(/\\\n/g, " ");
const code = (f: string) => text(f).split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
const UPGRADE = /\b(?:apt-get\s+(?:-\S+\s+)*upgrade|apk\s+upgrade)\b/;
const INSTALL = /\b(?:apt-get\s+(?:-\S+\s+)*install|apk\s+add)\b/;

test("the scan finds the images", () => assert.ok(dockerfiles.includes("Dockerfile") && dockerfiles.length >= 14, dockerfiles.join(", ")));

test("every stage that installs OS packages takes the distro's security upgrade first, behind the SECURITY_REFRESH hook", () => {
  for (const f of dockerfiles) {
    code(f).split(/^(?=FROM\s)/m).forEach((stage, n) => {
      const install = stage.search(INSTALL), up = stage.search(UPGRADE);
      if (install < 0 && up < 0) return;
      const where = `${f} stage ${n}`;
      assert.ok(up >= 0 && (install < 0 || up < install), `${where}: installs OS packages without running the security upgrade before them (apt-get upgrade -y / apk upgrade)`);
      const hook = stage.search(/^ARG SECURITY_REFRESH=\S+$/m);
      assert.ok(hook >= 0 && hook < up, `${where}: the upgrade needs 'ARG SECURITY_REFRESH=unset' before it in the same stage, so a rebuild's new value re-runs it`);
    });
  }
});

test("every shipped image's final stage takes the upgrade, unless it is FROM scratch or marked `# no-package-manager: <why>`", () => {
  for (const f of dockerfiles) {
    const last = code(f).split(/^(?=FROM\s)/m).at(-1)!;
    const marked = /^\s*#\s*no-package-manager:\s*\S/m.test(text(f).split(/^(?=FROM\s)/m).at(-1)!);
    const exempt = marked || /^FROM\s+scratch\b/i.test(last);
    assert.equal(UPGRADE.test(last) || INSTALL.test(last), !exempt, `${f}: its final stage ${exempt ? "runs a package manager step: drop the no-package-manager marker and upgrade" : "needs the distro's security upgrade (apt-get upgrade -y / apk upgrade), or `# no-package-manager: <why>` when its image has none"}`);
  }
});

test("no Dockerfile pins an OS package or checks a version floor, except the packages named by `# apt-pins:` under `# apt-source:` with an unexpired `# apt-expires:`", () => {
  const today = new Date().toISOString().slice(0, 10);
  const INSTALL_ARGS = /\b(?:apt-get\s+(?:-\S+\s+)*install|apk\s+add)\b([^&|;]*)/g;
  for (const f of dockerfiles) {
    const t = text(f);
    assert.ok(!/dpkg\s+--compare-versions|dpkg-query\s+-W/.test(t), `${f}: a version floor (the security upgrade replaces it)`);
    let source = false, repo = false, expires: string | undefined, allowed = new Set<string>(); // the comments right above an instruction cover that instruction only
    for (const l of t.split("\n")) {
      // Only an install whose every source is a repository URL is pinned with no expiry, and only when its instruction adds that
      // repository with its own key (`signed-by=`): a distro mirror needs none, so it keeps the expiry.
      if (/^\s*#\s*apt-source:/.test(l)) { repo = (!source || repo) && /apt-source:\s*https?:\/\//.test(l); source = true; }
      else if (/^\s*#\s*apt-expires:/.test(l)) expires = /apt-expires:\s*(\d{4}-\d{2}-\d{2})\s*$/.exec(l)?.[1] ?? "";
      else if (/^\s*#\s*apt-pins:/.test(l)) allowed = new Set(l.replace(/^\s*#\s*apt-pins:/, "").trim().split(/\s+/));
      else if (!l.trimStart().startsWith("#") && l.trim()) {
        const live = (expires !== undefined && expires >= today) || (repo && expires === undefined && /\bsigned-by=/.test(l));
        assert.ok(!source || live, `${f}: an apt-source marker needs \`# apt-expires: <YYYY-MM-DD>\` in the future above the same install: the pin it allows is deleted once the distro ships the fix`);
        for (const m of l.matchAll(INSTALL_ARGS)) {
          for (const arg of m[1]!.trim().split(/\s+/).filter((a) => /^'?[A-Za-z0-9][A-Za-z0-9.+-]*(?:=|>=)\S/.test(a))) {
            const name = arg.replace(/^'/, "").split(/>?=/)[0]!;
            assert.ok(source && live && allowed.has(name), `${f}: pins an OS package (${name}) that no unexpired apt-source marker names in \`# apt-pins:\`: ${l.trim().slice(0, 100)}`);
          }
        }
        source = false; repo = false; expires = undefined; allowed = new Set();
      }
    }
  }
});
