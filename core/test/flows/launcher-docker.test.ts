import { expect, test } from "bun:test";
import { daemonGone } from "../../launcher/docker.ts";

// The launcher's socket is a file bind: once Docker recreates its socket, only a restart of the launcher container reaches the
// new one, so the sweep exits on exactly that failure and the restart policy brings it back.
test("only Docker's own can't-connect answer reads as the daemon gone", () => {
  expect(daemonGone(new Error("docker ps failed: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"))).toBe(true);
  expect(daemonGone(new Error("docker ps failed: failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory"))).toBe(true);
  expect(daemonGone(new Error("docker inspect failed: Error: No such object: x"))).toBe(false);
  expect(daemonGone("network computer-net is missing")).toBe(false);
});
