// The rendered compose file (plan p7 Task 3): the one topology a release runs. It holds only image digests, exposure ports and the
// paths below, never a setting (spec 4.7); rendering twice with the same input is byte-identical. The body is JSON, which is valid
// YAML, so the output has one stable shape and the updater needs no YAML library.
import { z } from "zod";
import type { CoreManifest } from "./decide.ts";

export type Paths = { opt: string; data: string; secrets: string; dumps: string; run: string };
export const Paths: Paths = {
  opt: "/opt/aidenhq",
  data: "/var/lib/aidenhq",
  secrets: "/var/lib/aidenhq/secrets",
  dumps: "/var/lib/aidenhq/dumps",
  run: "/run/aidenhq",
};

/** How the install is reached. `ip` of a tailscale mode is this host's tailnet address, where 443 is published. */
export type Exposure =
  | { mode: "local"; lan: false }
  /** The LAN variant publishes the board on this host's own LAN address as well as loopback (sign-ins there finish by paste-back). */
  | { mode: "local"; lan: true; ip: string }
  | { mode: "public"; ip: string }
  | { mode: "tailscale"; name: string; ip: string }
  | { mode: "cloudflare"; domain: string };

export const HEADER = "# written by aidenhq-updater; edits are replaced\n";
export const PROJECT = "aidenhq";
/** The compose network the migrator and `open` run on (project name, then the network's). */
export const INTERNAL_NETWORK = `${PROJECT}_internal`;
/** The user the images run as; the vault view and every volume belong to it. */
export const UID = 10001;
const BOARD_PORT = 3121;
const APPS_PORT = 3130;
const KERNEL_PORT = 3000;
// The computers network's gateway: where the launcher binds its box listener (core/launcher/computer-net.sh's host-network route).
const BOX_GATEWAY = "10.231.10.1";

const RESERVED = new Set(["postgres", "kernel", "caddy", "cloudflared", "launcher"]);
/** The origin the Board is reached at in this mode: what its cookies, its CSRF check and an https-only sign-in must name. */
export function originOf(e: Exposure): string {
  switch (e.mode) {
    case "local":
      // The LAN variant is browsed at the LAN address, so that is the origin its CSRF check and cookies name.
      return e.lan ? `http://${e.ip}:${BOARD_PORT}` : `http://localhost:${BOARD_PORT}`;
    case "public":
      return `https://${e.ip}`;
    case "tailscale":
      return `https://${e.name}`;
    case "cloudflare":
      return `https://board.${e.domain}`;
  }
}

/** The origin template the kernel names app doors by (`{app}` is the app's name), or none where a mode has no doors (tailscale). */
export function appOriginOf(e: Exposure): string | undefined {
  switch (e.mode) {
    case "local":
      return `http://{app}.localhost:3130`;
    case "public":
      return `https://{app}.${e.ip.replaceAll(".", "-")}.sslip.io`;
    case "cloudflare":
      return `https://{app}.${e.domain}`;
    case "tailscale":
      return undefined;
  }
}

type Service = Record<string, unknown>;
const log = { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } };

// A foreign-runtime module's compose fragment (voice, a TDLib session): the only module code the updater runs. It joins only the
// internal network, asks for no privilege, and keeps its state in Docker named volumes (`<volume>:<absolute path in the container>`):
// a named volume has no host path a module could redirect with a symlink, unlike a bind mount.
const Foreign = z.strictObject({
  image: z.string(),
  service: z.strictObject({
    command: z.array(z.string()).optional(),
    volumes: z.array(z.string()).optional(),
  }),
});
const VOLUME = /^([a-z][a-z0-9-]{0,40}):(\/[A-Za-z0-9._/-]*)(:ro)?$/;

function foreignService(m: CoreManifest, name: string): { service: Service; volumes: string[] } {
  const f = Foreign.safeParse(m.foreign[name]);
  if (!f.success) throw new Error(`foreign module ${name} has no valid service in ${m.release}: ${f.error.issues[0]?.message ?? "unknown shape"}`);
  const image = m.images[f.data.image];
  if (!image) throw new Error(`foreign module ${name} names image ${f.data.image}, which ${m.release} does not pin`);
  const named: string[] = [];
  const volumes = (f.data.service.volumes ?? []).map((v) => {
    const parsed = VOLUME.exec(v);
    if (!parsed || parsed[2]?.split("/").some((c) => c === ".." || c === ".")) throw new Error(`foreign module ${name} mounts ${v}: only a named volume (<name>:<absolute path>) is allowed, never a host path`);
    const volume = `${name}-${parsed[1]}`;
    named.push(volume);
    return `${volume}:${parsed[2]}${parsed[3] ?? ""}`;
  });
  return { service: { image, ...f.data.service, ...(volumes.length ? { volumes } : {}), restart: "unless-stopped", networks: ["internal"], logging: log }, volumes: named };
}

function caddy(m: CoreManifest, e: Exposure, paths: Paths): Service {
  const loop = (port: number) => `127.0.0.1:${port}:${port}`;
  const ports = [loop(BOARD_PORT), loop(APPS_PORT)];
  if (e.mode === "local" && e.lan) ports.splice(1, 0, `${e.ip}:${BOARD_PORT}:${BOARD_PORT}`);
  if (e.mode === "public") ports.push("443:443");
  if (e.mode === "tailscale") ports.push(`${e.ip}:443:443`);
  const volumes = [`${paths.opt}/Caddyfile:/etc/caddy/Caddyfile:ro`, `${paths.data}/caddy:/data`];
  if (e.mode === "tailscale") volumes.push("/var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock");
  return { image: m.images.caddy, restart: "unless-stopped", depends_on: ["kernel"], ports, volumes, networks: ["internal"], logging: log };
}

/** The compose file for one release and one exposure. `foreignEnabled` is what the kernel's `PUT /config` lists. */
export function renderCompose(m: CoreManifest, e: Exposure, o: { launcher: boolean; foreignEnabled?: string[] }, paths: Paths = Paths): string {
  const services: Record<string, Service> = {
    postgres: {
      image: m.images.postgres,
      restart: "unless-stopped",
      env_file: [`${paths.opt}/postgres.env`],
      volumes: [`${paths.data}/postgres:/var/lib/postgresql`],
      healthcheck: { test: ["CMD-SHELL", 'pg_isready -h 127.0.0.1 -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"'], interval: "2s", timeout: "3s", retries: 30 },
      networks: ["internal"],
      logging: log,
    },
    kernel: {
      image: m.images.aidenhq,
      command: ["kernel"],
      restart: "unless-stopped",
      stop_grace_period: "30s",
      user: `${UID}:${UID}`,
      depends_on: { postgres: { condition: "service_healthy" } },
      env_file: [`${paths.opt}/kernel.env`],
      environment: { AIDENHQ_RELEASE: m.release, AIDENHQ_SECRETS: paths.secrets, AIDENHQ_RUN_DIR: "/run/kernel", AIDENHQ_PORT: String(KERNEL_PORT), AIDENHQ_HOST: "0.0.0.0", AIDENHQ_BOARD_ORIGIN: originOf(e), ...(appOriginOf(e) ? { AIDENHQ_APP_ORIGIN: appOriginOf(e) } : {}) },
      // The vault view and the updater's socket directory are the kernel process's alone: the worker's sandbox binds neither.
      volumes: [`${paths.secrets}:${paths.secrets}`, `${paths.run}/updater:${paths.run}/updater`, `${paths.data}/kernel:${paths.data}/kernel`],
      tmpfs: ["/run/kernel:uid=10001,gid=10001,mode=0700"],
      // What bubblewrap needs to build a worker's namespaces and a fresh /proc under Docker: a profile that allows `userns`, `mount`
      // and `pivot_root`, a seccomp profile that allows the namespace and mount calls, and an unmasked /proc. No added capability.
      security_opt: ["apparmor=aidenhq-kernel", `seccomp=${paths.opt}/kernel-seccomp.json`, "systempaths=unconfined"],
      networks: ["internal"],
      logging: log,
    },
    caddy: caddy(m, e, paths),
  };
  if (e.mode === "cloudflare") {
    services.cloudflared = {
      image: m.images.cloudflared,
      command: ["tunnel", "--no-autoupdate", "--config", "/etc/cloudflared/config.yml", "run"],
      restart: "unless-stopped",
      depends_on: ["caddy"],
      volumes: [`${paths.opt}/cloudflared:/etc/cloudflared:ro`],
      networks: ["internal"],
      logging: log,
    };
  }
  if (o.launcher) {
    // The only service that mounts the Docker socket. It runs on the host network and binds its box listener on the computers
    // network's gateway address (computer-net.sh's one allow); its control listener stays on loopback.
    services.launcher = {
      image: m.images.aidenhq,
      command: ["launcher"],
      restart: "unless-stopped",
      stop_grace_period: "30s",
      network_mode: "host",
      user: "0:0",
      environment: {
        LAUNCHER_LISTEN: "127.0.0.1:8201",
        LAUNCHER_BOX_LISTEN: `${BOX_GATEWAY}:8200`,
        LAUNCHER_STATE: `${paths.data}/launcher`,
        LAUNCHER_KEY_FILE: `${paths.data}/launcher/key`,
        KERNEL_URL: `http://127.0.0.1:${BOARD_PORT}`,
      },
      volumes: ["/var/run/docker.sock:/var/run/docker.sock", `${paths.data}/launcher:${paths.data}/launcher`],
      logging: log,
    };
  }
  const named: Record<string, Record<string, never>> = {};
  for (const name of [...(o.foreignEnabled ?? [])].sort()) {
    if (name in services || RESERVED.has(name)) throw new Error(`foreign module ${name} would replace the release's own service ${name}`);
    const f = foreignService(m, name);
    services[name] = f.service;
    for (const v of f.volumes) named[v] = {};
  }
  const doc = { name: PROJECT, services, networks: { internal: {} }, ...(Object.keys(named).length ? { volumes: named } : {}) };
  return `${HEADER}${JSON.stringify(doc, null, 2)}\n`;
}
