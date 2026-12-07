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
