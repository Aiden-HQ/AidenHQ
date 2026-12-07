import { randomBytes } from "node:crypto";
import { PlatformFault } from "./checks.js";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";

/**
 * A one-shot helper's request and answer, carried as files. Docker delivers stdin and an attached stdout over the hijacked
 * `POST /containers/{id}/attach`, and the Docker socket proxy (systemd-socket-proxyd) does not carry that stream: a helper
 * never saw a request on stdin, and its answer never came back. Both files live on a host path the daemon can bind —
 * apps-mcp mounts the repo at the same path inside and out — so every `--mount` source resolves to the file written here.
 *
 * A request can carry a bearer token and an answer can carry app data, so the directory is 0700 (only apps-mcp's own user
 * may traverse or list it). The request is 0444 (no write). The answer is 0666 because the helper runs as another uid
 * (an app's process user for the identity scan, 65534 for a render) and writes it; the random name and the private
 * directory keep it from anyone else, and both files are removed as soon as the run ends.
 */
interface OneShotFile {
  /** The host path of the request or answer file. `--mount` binds it at the same path inside the container. */
  path: string;
  mount: string[];
  cleanup: () => void;
}

/** Files a killed apps-mcp never cleaned up: no run lasts an hour, so an older one is an orphan. */
const prune = (dir: string): void => {
  const cutoff = Date.now() - 3_600_000;
  for (const name of readdirSync(dir)) {
    // ignore: another call may have removed it between the listing and the stat
    const old = (() => { try { return statSync(`${dir}/${name}`).mtimeMs < cutoff; } catch { return false; } })();
    if (old) rmSync(`${dir}/${name}`, { force: true });
  }
};
const oneShotFile = (appsData: string, kind: string, ext: string, body: string, mode: number): OneShotFile => {
  const dir = `${appsData}/.platform/.one-shot`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  prune(dir);
  const path = `${dir}/${kind}-${randomBytes(12).toString("hex")}.${ext}`;
  writeFileSync(path, body, { mode, flag: "wx" });
  chmodSync(path, mode); // the process umask may have narrowed a 0666 answer; the helper's uid must still write it
  return {
    path,
    mount: ["--mount", `type=bind,source=${path},target=${path}${mode === 0o444 ? ",readonly" : ""}`],
    cleanup: () => rmSync(path, { force: true }),
  };
};

/** The request (`one-shot.cjs` reads it from argv[1]) and where the helper writes its answer (`AIDENHQ_ONE_SHOT_ANSWER`). */
export function oneShotInput(appsData: string, body: string, kind: string) {
  const request = oneShotFile(appsData, kind, "json", body, 0o444);
  const answer = oneShotFile(appsData, kind, "answer", "", 0o666);
  return {
    path: request.path,
    mount: request.mount,
    answer: answer.path,
    answerMount: answer.mount,
    cleanup: () => {
      request.cleanup();
      answer.cleanup();
    },
  };
}

/** An answer file alone, for a helper that takes no request (the health probe). */
export function oneShotAnswer(appsData: string, kind: string) {
  const answer = oneShotFile(appsData, kind, "answer", "", 0o666);
  return { answer: answer.path, mount: answer.mount, cleanup: answer.cleanup };
}

/** The `docker` calls the runner needs; platform.ts passes its own wrapper (same env, timeout and error shape). */
type DockerExec = (args: string[], o?: { timeout?: number; both?: boolean }) => Promise<string>;

/**
 * Run one one-shot helper detached and return its complete answer from the answer file. Nothing here depends on Docker's
 * hijacked attach: `docker run -d` only creates and starts the container, `docker wait` is an ordinary request, and the
 * helper writes to a mounted file instead of stdout. `--rm` stays, so a container left behind by a killed apps-mcp is
 * removed by the daemon at its exit rather than kept; the answer never lands in Docker's log driver either.
 */
export async function oneShotRun(docker: DockerExec, args: string[], name: string, answer: string, o: { timeout: number }): Promise<string> {
  const run = ["run", "-d", "--name", name, "-e", `AIDENHQ_ONE_SHOT_ANSWER=${answer}`, ...args.slice(1)];
  // ignore: the helper may have crashed before writing; the checks below say so instead of parsing an empty answer
  const read = () => { try { return readFileSync(answer, "utf8"); } catch { return ""; } };
  const fail = (message: string, code?: number) => Object.assign(new Error(message), { stdout: read(), code, killed: false });
  try {
    await docker(run, { timeout: o.timeout });
    const code = await docker(["wait", name], { timeout: o.timeout }).then((s) => Number(s.trim()), async (err: Error) => {
      // `--rm` can remove the container at its exit before `wait` asks, which reads as `no such container`: that is the
      // outcome this waits for, and the answer file still tells. Any other failure (a dropped connection, the daemon down)
      // says nothing about the helper and must not be mistaken for it ending: the platform, not the app, failed. It is
      // raised as a PlatformFault so the health probe records a fault rather than reading it as the app's outage.
      const gone = await docker(["inspect", name], { timeout: 10_000 }).then(() => false, (e: Error) => /no such (container|object)/i.test(e.message));
      if (!gone) throw new PlatformFault(`docker wait failed: ${err.message}`);
      return undefined;
    });
    if (code !== undefined && Number.isInteger(code) && code !== 0) throw fail(`the one-shot helper exited ${code}${read().trim() ? `: ${read().trim().slice(-600)}` : " without writing an answer"}`, code);
    const text = read();
    try {
      JSON.parse(text);
    } catch {
      // A removed container's exit came from `--rm` before `wait` read it: the helper's own `HTTP <status>` (a failed health
      // answer) or any other output is what it meant to say, so classify it as the attached run did. Nothing written is a crash.
      const status = code ?? (/^HTTP /m.test(text) ? 2 : 1);
      throw fail(text.trim() ? `the one-shot helper wrote no parseable answer: ${text.trim().slice(-600)}` : `the one-shot helper exited ${status} without writing an answer`, status);
    }
    return text;
  } finally {
    // ignore: the container may already be gone (removed by `--rm` at exit); nothing is left to clean up
    await docker(["rm", "-f", name], { timeout: 15_000 }).catch(() => undefined);
  }
}

/** A container name unique per one-shot, so two calls for one app never collide (Docker names are global per daemon). */
export const oneShotName = (kind: string): string => `aidenhq-one-shot-${kind}-${randomBytes(6).toString("hex")}`;
