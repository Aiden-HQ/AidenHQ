// The frame's read from the kernel's Board API: who is signed in.
import { HttpStatusError, kernel, type C, type Of } from "./kernel";

export const frameApi = {
  // The kernel answers a signed-in member 403 `not_owner` (the Board is the owner's): that is the member's screen with Sign out, no splash.
  session: () =>
    kernel.get<Of<typeof C.SessionView>>("/api/session").catch((e: unknown): Of<typeof C.SessionView> => {
      if (e instanceof HttpStatusError && e.status === 403 && e.code === "not_owner") return { user: "", name: "", role: "member", ready: true, login: "password", build: "", recoveryNeeded: false };
      throw e;
    }),
};
