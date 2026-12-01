// Where a module's saved runtime state lives in the cluster (kernel/src/kube/secrets.ts, scripts/kube-render.ts, the chart's
// secret-runtime.yaml): the Secret `aidenhq-state-<module>`, mounted inside the module's /state at `.secret`.
export const STATE_SECRET_DIR = ".secret";
export const stateSecretName = (module: string) => `aidenhq-state-${module}`;
