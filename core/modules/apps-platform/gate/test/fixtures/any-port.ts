// Preloaded into the gate's process by main.test.ts: every listen takes a port the OS assigns, so the test never needs the
// gate's fixed ports free on the machine that runs it.
import { Server } from "node:http";

const listen = Server.prototype.listen;
Object.defineProperty(Server.prototype, "listen", {
  value(this: Server, ...args: unknown[]) {
    if (typeof args[0] === "number") args[0] = 0;
    return Reflect.apply(listen, this, args);
  },
});
