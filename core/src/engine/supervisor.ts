// Absurd's lease timer shares the worker's event loop, so a synchronously blocked loop needs a watchdog in another
// process: the child pings over IPC from its loop, and silence for two leases gets it killed and restarted.
export function supervise(cmd: string[], o: { leaseSeconds: number; env?: Record<string, string> }) {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let lastPing = Date.now();
  let stopped = false;
  const kills: { at: number; pid: number }[] = [];
  const start = () => {
    lastPing = Date.now();
    child = Bun.spawn(cmd, {
      env: { ...process.env, ...o.env },
      stdout: "inherit",
      stderr: "inherit",
      ipc() {
        lastPing = Date.now();
      },
      onExit() {
        if (!stopped) start();
      },
    });
  };
  const timer = setInterval(() => {
    if (child && Date.now() - lastPing > 2 * o.leaseSeconds * 1000) {
      kills.push({ at: Date.now(), pid: child.pid });
      lastPing = Date.now();
      child.kill(9);
    }
  }, 100);
  start();
  return {
    kills,
    pid: () => child?.pid,
    async stop() {
      stopped = true;
      clearInterval(timer);
      child?.kill("SIGTERM");
      await child?.exited;
    },
  };
}

export function pingParent(ms = 250): () => void {
  const send = process.send?.bind(process);
  if (!send) return () => undefined;
  const t = setInterval(() => send("ping"), ms);
  return () => clearInterval(t);
}
