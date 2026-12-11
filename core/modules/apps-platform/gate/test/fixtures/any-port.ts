// Preloaded into the gate's process by main.test.ts: every listen takes a port the OS assigns, so the test never needs the
// gate's fixed ports free on the machine that runs it, and each bound port is printed as `bound <asked> <got>`.
import { Server } from "node:http";
import type { AddressInfo } from "node:net";

const listen = Server.prototype.listen;
Object.defineProperty(Server.prototype, "listen", {
  value(this: Server, ...args: unknown[]) {
    const asked = args[0];
    if (typeof asked === "number") args[0] = 0;
    this.once("listening", () => {
      const a = this.address();
      if (a && typeof a === "object") console.log(`bound ${String(asked)} ${(a satisfies AddressInfo).port}`);
    });
    return Reflect.apply(listen, this, args);
  },
});
