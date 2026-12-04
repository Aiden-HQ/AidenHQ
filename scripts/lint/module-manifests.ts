// module.yaml's agent grants and secret map for server-manager. Compile checks the rest of the file.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check as test, assert, read, root, YAML } from "./lib.ts";

const def = YAML.parse(read("modules/server-manager/module.yaml"));

test("the connection is the module's own, untrusted, with the 1800 s tool timeout and check tagged named", () => {
  const c = def.connections.server_manager;
  assert.equal(c.url, "http://server-manager-ssh:8103/mcp");
  assert.equal(c.auth, "server_manager_service_key");
  assert.equal(c.returns, "untrusted");
  assert.equal(c.tool_timeout_sec, 1800);
  assert.deepEqual(c.tools.read, ["server_manager_config", "server_manager_status", "server_manager_check"]);
  assert.deepEqual(c.tools.write, ["server_manager_patch", "server_manager_reboot", "server_manager_host_key_reset"]);
  assert.deepEqual(c.tools.named, ["server_manager_check"]);
});

test("the agent's grants are exactly the spec's, and its heartbeat is the backstop", () => {
  const a = def.agents["server-manager"];
  assert.deepEqual(a.skills, ["server-manager.maintenance", "tasks.delegate-work"]);
  assert.equal(a.department, "platform");
  assert.equal(a.model, undefined); // the provider's default model
  assert.equal(a.timeout_sec, 1200);
  assert.equal(a.heartbeat, 4);
  assert.deepEqual(a.connections.server_manager, ["server_manager_config", "server_manager_status", "server_manager_check"]);
  assert.deepEqual(a.connections.apps, ["web_view", "app_view"]);
  assert.deepEqual(a.connections.paperclip_tasks, ["task_current", "task_get", "task_comments", "task_comment", "task_block", "task_finish", "task_list", "task_approvals"]);
  // The agent has no write: a patch and a reboot always come from a schedule or the owner's click.
  for (const t of ["server_manager_patch", "server_manager_reboot", "server_manager_host_key_reset"]) assert.ok(!a.connections.server_manager.includes(t));
});

test("the one secret is the JSON map the Sign-ins panel writes, and the service mounts it read-only", () => {
  assert.equal(def.secrets.provided[0].name, "servers_keys");
  assert.equal(def.secrets.provided[0].setup.pattern, "^\\{[\\s\\S]*\\}$");
  assert.equal(def.services.run.ssh.secrets[0], "servers_keys");
  assert.deepEqual(def.services.run.ssh.env.SERVERS_KEYS_FILE, "/run/secrets/servers_keys");
  assert.equal(def.services.run.ssh.port, 8103);
});


const html = read("modules/server-manager/service/src/page.html");

test("each machine's state line carries disk on / and /boot beside pending, security, reboot and last check", () => {
  // §9 lists the disk readout as part of the row's state: a full /boot turns a kernel update into a machine that does not come back.
  assert.match(html, /free on \//, "the row shows free space on /");
  assert.match(html, /free on \/boot/, "the row shows free space on /boot");
  for (const tag of ["reboot needed", "pending", "security", "checked "]) assert.ok(html.includes(tag), `the row shows ${tag}`);
  // Low space is flagged, not just printed.
  assert.match(html, /st\.disk\.root_free_gb < 1 \? "needs"/);
  assert.match(html, /st\.disk\.boot_free_gb < 1 \? "needs"/);
});

test("check now is a read: it calls server_manager_check and files nothing", () => {
  assert.ok(html.includes('tool("server_manager_check"'), "the page calls the check");
  assert.match(html, /"Check now"/);
  assert.match(html, /checking\.has\(name\)/, "a check in flight is not started twice");
  // The check is the read tool: it carries no record, so its call is the read name and nothing else.
  assert.ok(!/server_manager_check", \{[^}]*record/.test(html), "the check call carries no record");
});

test("the page's write actions file the typed kinds, never a command: patch, reboot, and a re-pin only on a changed key", () => {
  // §9: install security now and full update now file the same server-manager.patch a schedule would, with mode security or full;
  // the reboot files server-manager.reboot; and the re-pin is offered only while the machine is host-key-changed, with the
  // fingerprint the page was shown (§10), so a stale click cannot pin a third key.
  assert.ok(html.includes('tool("server_manager_patch"'), "the page files a patch");
  assert.ok(html.includes('tool("server_manager_reboot"'), "the page files a reboot");
  assert.ok(html.includes('tool("server_manager_host_key_reset"'), "the page offers a re-pin");
  assert.match(html, /patchNow\(name, "security"\)/);
  assert.match(html, /patchNow\(name, "full"\)/);
  assert.match(html, /st\.state === "host-key-changed" && st\.fingerprint/, "the re-pin is offered only with a fingerprint the page was shown");
  assert.match(html, /repinNow\(name, st\.fingerprint\)/);
  const repinDecl = html.indexOf("const repinAct"), repinUse = html.indexOf("...(repinAct ? [repinAct] : [])");
  assert.ok(repinDecl >= 0 && repinUse > repinDecl, "the re-pin is declared before the list that reads it");
  // §10: the fingerprint is on the card, in the state line, before the button — on a reload the earlier check's message is gone, so a
  // click that accepted an unseen key would be the whole defect.
  assert.match(html, /presented \$\{st\.fingerprint\}/, "the state line names the fingerprint the host presented");
  // The fingerprint renders in the card's state line, which the card draws before its action buttons: the owner reads the key
  // beside the button, never after accepting it.
  const stateLine = html.indexOf("const stTags = st ?");
  const actions = html.indexOf("h(\"div\", { className: \"acts\" }");
  assert.ok(stateLine > 0 && actions > stateLine, "the state line is built and drawn before the actions");
  assert.ok(html.slice(stateLine, actions).includes("presented ${st.fingerprint}"), "the fingerprint is in that state line");
  assert.ok(!/command|argv|shell/i.test(html), "the page sends no command, argv or shell word");
  // A `const` read above its declaration throws on the first render and blanks the page.
  assert.ok(html.indexOf("const st = stateOf[name];") < html.indexOf("const writeActs = ()"), "the readout is declared before the actions that read it");
});

test("the own-part task_finish refusal names a tool the Engineer is granted (#2166)", () => {
  // The refusal names the ending an own-part has; an Engineer that works a part of the owner's task must be able to call it.
  // The compiled grant is pinned at the compiler's agents test; this ties the two so neither drifts from the refusal.
  const tools = read("modules/tasks/connections/tasks-mcp/src/tools.ts");
  const refusal = /this is your part of the user's task[^"]*/.exec(tools)?.[0];
  assert.ok(refusal, "tasks-mcp's own-part task_finish refusal is not where this test reads it");
  const named = [...new Set(refusal.match(/task_[a-z_]+/g) ?? [])];
  assert.deepEqual(named, ["task_handoff"], "an own-part has one ending: the handoff");
  const engineer = /^ {2}engineer:\n([\s\S]*?)(?=^ {2}\S|\Z)/m.exec(read("modules/engineering/module.yaml"))?.[1] ?? "";
  const grant = /paperclip_tasks:\s*\[([^\]]*)\]/.exec(engineer)?.[1].split(",").map((t) => t.trim()) ?? [];
  for (const t of named) assert.ok(grant.includes(t), `the Engineer's own-part refusal names ${t}, which its paperclip_tasks does not grant`);
});


const aria = fileURLToPath(new URL("modules/aria/", root));

test("nothing in the module is written for one owner", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? (f === "node_modules" ? [] : walk(join(d, f))) : [join(d, f)]));
  for (const f of walk(aria)) assert.doesNotMatch(readFileSync(f, "utf8"), new RegExp(["mu" + "dit", "du" + "bai", "poly" + "gon"].join("|"), "i"), f);
});
