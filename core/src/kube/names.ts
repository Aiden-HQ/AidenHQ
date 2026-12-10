// The hosted install's fixed names: ports, labels, object names, environment names and mount points. The chart
// (deploy/helm/core) and docs/hosting/kubernetes.md name the same values; render.sh checks the ones the chart renders.

/** Every object the host creates carries these: one inventory by label for pause, upgrade, node moves and offboarding. */
export const OWNER_LABEL = "aidenhq.ai/owner";
export const OWNER = "host";
export const GEN_LABEL = "aidenhq.ai/gen";
/** Which part of the install an object belongs to: `release` (Postgres, kernel, gate, module services) or `box`. */
export const PART_LABEL = "aidenhq.ai/part";
/** The object's own name, for selectors and the NetworkPolicies the chart owns. */
export const NAME_LABEL = "aidenhq.ai/name";
/** The component (host, kernel, gate, postgres, a module service's name): what the platform's clusterwide policies select on. */
export const COMPONENT_LABEL = "app.kubernetes.io/component";
/** Every box pod: the platform's policies let it reach only the box listener. */
export const ROLE_LABEL = "aidenhq.ai/role";
export const BOX_ROLE = "job";
/** A box's Docker network on a server, as a label the chart's policies select on. */
export const NET_LABEL = "aidenhq.ai/net";
/** The roles the chart's policies tell apart (besides BOX_ROLE): an app's pods, a page canary's browser, a CI runner. */
export const APP_ROLE = "app";
export const CANARY_ROLE = "canary";
export const RUNNER_ROLE = "runner";
/** On an app's pods: its run id (the gate's app door admits these). On a job that renders an app: that app's run id. */
export const APP_LABEL = "aidenhq.ai/app";
export const APP_NET_LABEL = "aidenhq.ai/app-net";
/** An app generation's wanted state (`up`, `down`): what a pause or a node move stopped comes back only when it was up. */
export const WANT_ANNOTATION = "aidenhq.ai/want";
/** Every app generation's Service and Deployment name starts here: the gate reaches an app only at such a name. */
export const APP_PREFIX = "app--";
/** A box's launcher id, kept whole (a pod name is a DNS label). */
export const RUN_ANNOTATION = "aidenhq.ai/run";

/** The host pod's ports: the private updater API, the launcher's control listener and its box listener. */
export const UPDATER_PORT = 8300;
export const LAUNCHER_PORT = 8201;
export const BOX_PORT = 8200;
export const KERNEL_PORT = 3000;
export const METRICS_PORT = 9464;
export const GATE_PORTS = { visitor: 3130, app: 3131, canary: 3132 } as const;
export const POSTGRES_PORT = 5432;

/** The ConfigMap the host keeps its state in: the updater's store, holds and flags. */
export const STATE_CONFIGMAP = "aidenhq-updater";
/** The chart's claims. */
export const DATA_CLAIM = "data";
export const PG_CLAIM = "pg";
/** Secrets the platform provides (ESO from Secret Manager): Postgres's login and the master key. */
export const POSTGRES_SECRET = "aidenhq-postgres";
export const MASTER_KEY_SECRET = "aidenhq-master-key";
/** The host's own keys for the private API (updater and launcher), written by the chart once. */
export const HOST_KEYS_SECRET = "aidenhq-host-keys";

/** Where the data claim is mounted in the host and every consumer: the server layout (compose.ts Paths). */
export const DATA_ROOT = "/var/lib/aidenhq";
/** The host's in-memory folder the vault files are projected into before they become each pod's own Secret. */
export const FILES_DIR = "/run/aidenhq/files";
/** Where the master key and the host keys are mounted in the host pod. */
export const MASTER_KEY_FILE = "/run/aidenhq/master/key";
export const UPDATER_KEY_FILE = "/run/aidenhq/keys/updater";
export const LAUNCHER_KEY_FILE = "/run/aidenhq/keys/launcher";

/** The release's services the host renders itself (compose's reserved set minus what a server alone needs). */
export const HOSTED_RESERVED = ["postgres", "kernel", "gate"] as const;
/** Compose services that have no place on Kubernetes: the platform's Gateway is the edge and the launcher lives in the host. */
export const SERVER_ONLY = new Set(["caddy", "cloudflared", "front", "launcher"]);

/** A box pod that stays Pending this long fails as a recoverable outcome. */
export const PENDING_MS = 5 * 60_000;

/** Every name a host-created object may take: a DNS label (63 characters). */
export const dnsLabel = (s: string): string => {
  const x = s.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  return x.length <= 63 ? x : `${x.slice(0, 54)}-${hash8(x)}`;
};
function hash8(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** A label value Kubernetes accepts (63 characters of [A-Za-z0-9._-], alphanumeric at both ends), or null. */
export const labelValue = (v: string): string | null => (/^(([A-Za-z0-9][-A-Za-z0-9_.]{0,61})?[A-Za-z0-9])?$/.test(v) ? v : null);
