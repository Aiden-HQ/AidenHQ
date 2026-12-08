// The frame's reads from the kernel's Board API: who is signed in, the board (the Agents door's live dot and spend), and
// the connections that need reconnecting (the phone's More sheet).
import { HttpStatusError, kernel, type C, type Of } from "./kernel";

export const frameApi = {
  // The kernel answers a signed-in member 403 `not_owner` (the Board is the owner's): that is the member's screen with Sign out, no splash.
  session: () =>
    kernel.get<Of<typeof C.SessionView>>("/api/session").catch((e: unknown): Of<typeof C.SessionView> => {
      if (e instanceof HttpStatusError && e.status === 403 && e.code === "not_owner") return { user: "", name: "", role: "member", ready: true, login: "password", build: "" };
      throw e;
    }),
  board: () => kernel.get<Of<typeof C.Board>>("/api/board"),
  reconnect: () => kernel.get<Of<typeof C.ReconnectBanner>>("/api/connections/banner"),
};
