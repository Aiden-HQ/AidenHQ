// "typing…" in the owner chat while a task's run is live: after the owner's message is delivered, sendChatAction goes right away
// and every ~4 s, and every ~5 s the task's state is read from the kernel; it goes on while the task is working or its job is
// queued or held, so the owner sees the agent is on it. Telegram clears the indicator when the bot posts a reply; the next tick
// restores it while the run is live. One loop per task (a second message to the same task reuses it); it ends when the run
// ends or fails, on /stop, after a 30 s grace if no run ever appeared, or at 2 h. A failed action or read never affects delivery.
import type { Kernel } from "./kernel.js";

const ACTION_MS = 4_000, READ_MS = 5_000, GRACE_MS = 30_000, CAP_MS = 2 * 3_600_000, MAX_READ_FAILS = 6;

type Deps = {
  token: string; /** The paired chat now (pairing can change without a restart). */ chatId: () => string; kernel: Pick<Kernel, "taskState">;
  fetcher?: typeof fetch; now?: () => number; sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const naps = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  const end = () => (clearTimeout(t), signal.removeEventListener("abort", end), done());
  const t = setTimeout(end, ms);
  signal.addEventListener("abort", end, { once: true });
});

export function makeTyping({ token, chatId, kernel, fetcher = fetch, now = Date.now, sleep = naps }: Deps) {
  const loops = new Map<string, AbortController>();
  const action = () => {
    const chat_id = chatId();
    return chat_id ? fetcher(`https://api.telegram.org/bot${token}/sendChatAction`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id, action: "typing" }), signal: AbortSignal.timeout(10_000) }).catch(() => null) : null;
  };
  const live = async (task: string): Promise<boolean | undefined> => {
    try {
      const s = (await kernel.taskState(task)).tasks?.[0];
      return s ? s.kind === "working" || s.reason === "job_queued" || s.reason === "job_held" : false;
    } catch { return undefined; }
  };
  const run = async (task: string, ctl: AbortController) => {
    const started = now();
    let lastAction = -Infinity, lastRead = started, seenLive = false, fails = 0;
    while (!ctl.signal.aborted && now() - started < CAP_MS) {
      if (now() - lastAction >= ACTION_MS) { lastAction = now(); await action(); }
      if (now() - lastRead >= READ_MS) {
        lastRead = now();
        const on = await live(task);
        fails = on === undefined ? fails + 1 : 0;
        if (on) seenLive = true;
        else if (on === false && (seenLive || now() - started >= GRACE_MS)) break;
        if (fails >= MAX_READ_FAILS) break;
      }
      await sleep(1_000, ctl.signal);
    }
  };
  return {
    /** Starts typing for `task` (its id), unless a loop already runs for it. */
    start(task: string | undefined): void {
      if (!task || loops.has(task)) return;
      const ctl = new AbortController();
      loops.set(task, ctl);
      void run(task, ctl).catch(() => {}).finally(() => loops.delete(task));
    },
    /** Ends the loop for `task` (/stop). */
    stop(task: string): void { loops.get(task)?.abort(); },
  };
}
