import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

/**
 * A one-shot helper's request, carried as a read-only file the container reads instead of stdin. Docker delivers stdin
 * over the hijacked `POST /containers/{id}/attach`, and the Docker socket proxy (systemd-socket-proxyd) forwards the
 * byte stream but not the attach: a one-shot with `-i` then never sees its request and prints nothing. The file is
 * created on a host path the daemon can bind — apps-mcp mounts the repo at the same path inside and out — so every
 * `--mount` source resolves to the file the platform just wrote.
 *
 * A request can carry a bearer token, so the directory is 0700 (only apps-mcp's own user may traverse or list it) and
 * the file is 0444 (no write): the helper runs as another uid inside its own mount namespace and only ever sees the one
 * file mounted at its own path, never its directory. The name is random and the file is removed as soon as the run ends.
 */
interface OneShotInput {
  /** `--mount` and its value: a read-only bind of the request file at the same path inside the container. */
  mount: string[];
  /** The path to append to the helper's argv (`node -e <script> <path>`). */
  path: string;
  cleanup: () => void;
}

export function oneShotInput(appsData: string, body: string, kind: string): OneShotInput {
  const dir = `${appsData}/.platform/.one-shot`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = `${dir}/${kind}-${randomBytes(12).toString("hex")}.json`;
  writeFileSync(path, body, { mode: 0o444, flag: "wx" });
  return {
    path,
    mount: ["--mount", `type=bind,source=${path},target=${path},readonly`],
    cleanup: () => rmSync(path, { force: true }),
  };
}

/** The `docker` calls the runner needs; platform.ts passes its own wrapper (same env, timeout and error shape). */
type DockerExec = (args: string[], o?: { timeout?: number; both?: boolean }) => Promise<string>;

/**
 * Run one one-shot helper and return its complete stdout. `docker run -d` only creates and starts the container over
 * ordinary HTTP, `docker wait` gives its exit status and `docker logs` its output — all plain requests. That is deliberate:
 * an attached `docker run` carries the helper's stdout over Docker's hijacked `POST /containers/{id}/attach`, and the CLI
 * half-closes that socket as soon as it has no stdin to send (its hijackedIOStreamer calls CloseWrite unconditionally).
 * systemd-socket-proxyd tears the whole pair down on that half-close, so the attached answer never reaches us, even when the
 * request did. Nothing here depends on the attach stream. The container is removed whatever happens.
 */
export async function oneShotRun(docker: DockerExec, args: string[], name: string, o: { timeout: number }): Promise<string> {
  // `--rm` would delete the container as it exits, before `logs` could read the answer; this runner removes it itself.
  const base = args[0] === "run" ? ["run", ...args.slice(1).filter((a) => a !== "--rm")] : args;
  const run = base[0] === "run" ? ["run", "-d", "--name", name, ...base.slice(1)] : base;
  try {
    await docker(run, { timeout: o.timeout });
    const code = Number((await docker(["wait", name], { timeout: o.timeout })).trim());
    if (!Number.isInteger(code)) throw new Error(`docker wait printed no exit status for ${name}`);
    const out = await docker(["logs", name], { timeout: o.timeout });
    // `docker wait` prints the helper's own exit status: a non-zero one had no answer to give, so the caller must not parse.
    if (code !== 0) {
      const detail = await docker(["logs", name], { timeout: o.timeout }).catch(() => out);
      throw Object.assign(new Error(`the one-shot helper exited ${code}${detail.trim() ? `: ${detail.trim().slice(-600)}` : ""}`), { stdout: detail, code, killed: false });
    }
    return out;
  } finally {
    // ignore: the container may already be gone (an exited one removed, or the daemon replaced); nothing is left to clean up
    await docker(["rm", "-f", name], { timeout: 15_000 }).catch(() => undefined);
  }
}

/** A container name unique per one-shot, so two calls for one app never collide (Docker names are global per daemon). */
export const oneShotName = (kind: string): string => `aidenhq-one-shot-${kind}-${randomBytes(6).toString("hex")}`;
