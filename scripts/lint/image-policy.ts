// One security-update policy for the images core ships ([R:safety.supply-chain]): every Dockerfile under core/ that installs OS packages
// takes the distro's security upgrade at build time, behind the one cache hook a rebuild changes (ARG SECURITY_REFRESH: a new value misses the upgrade layer), and carries no
// per-package version pin or floor. The three long-running service images (gate, Telegram, WhatsApp) carry no revision label
// (it changed their digest on every release, so every update recreated them). The fake images of core/test are test fixtures:
// never shipped, so exempt.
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

test("every shipped image's final stage takes the upgrade, except the two with no package manager", () => {
  const NO_PACKAGE_MANAGER = ["modules/monitoring/prometheus/Dockerfile", "modules/monitoring/alertmanager/Dockerfile"];
  for (const f of dockerfiles) {
    const last = code(f).split(/^(?=FROM\s)/m).at(-1)!;
    assert.equal(UPGRADE.test(last), !NO_PACKAGE_MANAGER.includes(f), `${f}: its final stage ${NO_PACKAGE_MANAGER.includes(f) ? "gained a package manager step: drop it from the exemption and upgrade" : "needs the distro's security upgrade (apt-get upgrade -y / apk upgrade) behind ARG SECURITY_REFRESH"}`);
  }
});

test("no Dockerfile pins an OS package or checks a version floor", () => {
  for (const f of dockerfiles) {
    const t = text(f);
    assert.ok(!/dpkg\s+--compare-versions|dpkg-query\s+-W|^\s*#\s*apt-source:/m.test(t), `${f}: a version floor or an apt-source line (the security upgrade replaces them)`);
    for (const l of t.split("\n").filter((l) => !l.trimStart().startsWith("#")))
      assert.ok(!/\b(?:apt-get\s+(?:-\S+\s+)*install|apk\s+add)\b[^&|;]*\s'?[A-Za-z0-9][A-Za-z0-9.+-]*(?:=|>=)[^\s]/.test(l), `${f}: pins an OS package: ${l.trim().slice(0, 120)}`);
  }
});

test("the service images carry no revision label", () => {
  for (const f of ["modules/apps-platform/gate/Dockerfile", "modules/telegram/adapter/Dockerfile", "modules/whatsapp/adapter/Dockerfile"])
    assert.ok(!/REVISION|image\.revision/.test(text(f)), `${f}: a revision label changes the digest on every release and recreates the service`);
});
