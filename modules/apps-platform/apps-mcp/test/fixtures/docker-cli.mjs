#!/usr/bin/env node
// A stand-in for the Docker CLI, faithful in the one thing this test is about: `docker run` attaches stdout over the
// hijacked POST /containers/{id}/attach and half-closes that socket as soon as it has no stdin to send (the real CLI's
// hijackedIOStreamer calls CloseWrite unconditionally). `docker run -d`, `wait`, `logs` and `rm` use ordinary requests.
// The socket path in DOCKER_HOST is the forwarder under test.
import { request } from "node:http";

const SOCK = String(process.env.DOCKER_HOST ?? "").replace(/^unix:\/\//, "");
const argv = process.argv.slice(2);
const call = (method, path, body, raw = false) => new Promise((ok, no) => {
  const r = request({ socketPath: SOCK, path, method, headers: body ? { "content-type": "application/json" } : {} }, (res) => {
    const chunks = [];
    res.on("data", (d) => chunks.push(d)).on("end", () => ok({ status: res.statusCode, body: raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString() }));
  });
  r.on("error", no);
  if (body) r.write(body);
  r.end();
});
const die = (m) => { process.stderr.write(`fake docker: ${m}\n`); process.exit(125); };
const VALUE = new Set(["--name", "--mount", "--pull", "--network", "--user", "--pid", "--cap-drop", "--security-opt", "--memory", "--cpus", "--pids-limit", "--shm-size", "--dns", "--tmpfs", "-e", "--label", "--entrypoint", "--workdir", "--log-driver"]);
const BOOL = new Set(["-d", "--detach", "--rm", "-i", "--interactive", "--init", "--read-only", "--no-healthcheck"]);

const parseRun = (tokens) => {
  const flags = { detach: false, stdin: false, name: null, env: [] };
  let image, cmd;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "-d" || t === "--detach") { flags.detach = true; continue; }
    if (t === "-i" || t === "--interactive") { flags.stdin = true; continue; }
    if (t === "--rm") continue;
    if (t === "-e" || t === "--env") { flags.env.push(tokens[++i]); continue; }
    if (BOOL.has(t)) continue;
    if (VALUE.has(t)) { if (t === "--name") flags.name = tokens[++i]; else i++; continue; }
    if (t.startsWith("--") && t.includes("=")) continue;
    if (!image) image = t; else { cmd = tokens.slice(i); break; }
  }
  return { ...flags, image, cmd: cmd ?? [] };
};
const demux = (buf, write) => {
  let off = 0;
  while (off + 8 <= buf.length) {
    const type = buf[off];
    const size = buf.readUInt32BE(off + 4);
    write(type, buf.subarray(off + 8, off + 8 + size));
    off += 8 + size;
  }
};
// `docker logs` without a TTY writes the demultiplexed payloads only.
const stream = (buf) => void demux(buf, (t, b) => (t === 2 ? process.stderr : process.stdout).write(b));

const main = async () => {
  const [group, ...rest] = argv;
  if (group === "run") {
    const r = parseRun(rest);
    if (!r.image) die("run needs an image");
    const created = await call("POST", `/v1.57/containers/create?name=${encodeURIComponent(r.name ?? "")}`, JSON.stringify({ Image: r.image, Cmd: r.cmd, Env: r.env, AttachStdin: r.stdin, AttachStdout: !r.detach, AttachStderr: !r.detach, OpenStdin: r.stdin, Tty: false }));
    if (created.status !== 201) die(`create: ${created.body}`);
    const id = JSON.parse(created.body).Id;
    const started = await call("POST", `/v1.57/containers/${id}/start`);
    if (started.status >= 300) die(`start: ${started.body}`);
    if (r.detach) { process.stdout.write(`${id}\n`); return 0; }
    const frames = await new Promise((ok, no) => {
      const req = request({ socketPath: SOCK, path: `/v1.57/containers/${id}/attach?stream=1&stdout=1&stderr=1${r.stdin ? "&stdin=1" : ""}`, method: "POST", headers: { Connection: "Upgrade", Upgrade: "tcp" } });
      req.on("error", no);
      req.on("upgrade", (res, socket) => {
        const got = [];
        socket.on("data", (d) => got.push(d));
        socket.on("error", () => {});
        socket.on("close", () => ok(Buffer.concat(got)));
        // The CLI's CloseWrite: sent right away when there is no stdin (and after stdin's EOF when there is).
        if (r.stdin) { process.stdin.pipe(socket, { end: false }); process.stdin.on("end", () => socket.end()); } else socket.end();
      });
      req.end();
    });
    stream(frames);
    const waited = await call("GET", `/v1.57/containers/${id}/wait`);
    return waited.status === 200 ? JSON.parse(waited.body).StatusCode : 125;
  }
  if (group === "wait") {
    const r = await call("GET", `/v1.57/containers/${rest[0]}/wait`);
    if (r.status !== 200) die(`wait: ${r.body}`);
    process.stdout.write(`${JSON.parse(r.body).StatusCode}\n`);
    return 0;
  }
  if (group === "logs") {
    const r = await call("GET", `/v1.57/containers/${rest.at(-1)}/logs?stdout=1&stderr=1`, undefined, true);
    if (r.status !== 200) die(`logs: ${r.body}`);
    demux(r.body, (t, b) => (t === 2 ? process.stderr : process.stdout).write(b));
    return 0;
  }
  if (group === "rm") {
    const name = rest.filter((x) => !x.startsWith("-")).at(-1);
    const r = await call("DELETE", `/v1.57/containers/${name}?force=1`);
    if (r.status >= 300) die(`rm: ${r.body}`);
    process.stdout.write(`${name}\n`);
    return 0;
  }
  if (group === "image" && rest[0] === "inspect") { return 0; }
  if (group === "inspect") {
    const r = await call("GET", `/v1.57/containers/${rest.at(-1)}/json`);
    if (r.status === 404) die(`Error: No such container: ${rest.at(-1)}`);
    process.stdout.write(r.body);
    return 0;
  }
  die(`unsupported: ${argv.join(" ")}`);
};
main().then((code) => process.exit(code ?? 0), (e) => die(String(e?.message ?? e)));
