// An app is enabled in core.apps whenever its module declares it; the module itself may still be disabled or not yet loaded
// (a rebuild in flight). That is "not ready", never "no such app": every read that names an app says which it is.
export const notReady = (name: string, module: { module: string; enabled: boolean; state: string } | undefined) =>
  module === undefined
    ? undefined
    : !module.enabled
      ? `app ${name} is not ready: its module ${module.module} is disabled`
      : module.state !== "loaded"
        ? `app ${name} is not ready: its module ${module.module} is not loaded (${module.state})`
        : undefined;
