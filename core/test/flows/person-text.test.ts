import { expect, test } from "bun:test";
import { toPersonProblem } from "../../src/text/index.ts";

test("a command to run and a template blank are refused; mentions, links and plain prose are not", () => {
  for (const bad of ["sudo AIDENHQ_USER=<host-user> bash <host-checkout>/ops/vm/setup.sh", "run `sudo reboot` now", "- $ sudo systemctl restart x", "aidenhq-updater update core-2026.12.1", "bash ~/aidenhq/ops/vm/setup.sh", "Pick a <release-name> first", "Set <HOST_USER>", "Please run sudo reboot on the host", "Please run bash ./ops/vm/setup.sh", "```\nsudo x <host-user>\n```", "```\nsudo apt update\n```"]) {
    expect([bad, toPersonProblem(bad) !== null]).toEqual([bad, true]);
  }
  for (const ok of ["Hi <@U123ABC>, see <#C0123|general> and <https://a.b/c?d=1|the doc> <mailto:a@b.co> <!here> <!subteam^S1|@team>", "Never use sudo for this: the updater does it.", "Do not run sudo reboot while the restore runs.", "the `sudo` rule", "List<string> and <br>", "ssh tunnel to the box"]) {
    expect([ok, toPersonProblem(ok)]).toEqual([ok, null]);
  }
});
