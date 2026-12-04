// module.yaml's agent grants and secret map. Compile checks the rest of the file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const YAML = createRequire(join(root, "../../scripts/package.json"))("yaml") as { parse: (s: string) => any };
const def = YAML.parse(readFileSync(join(root, "module.yaml"), "utf8"));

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

