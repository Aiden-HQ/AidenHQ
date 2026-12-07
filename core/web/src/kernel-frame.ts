// The frame's reads from the kernel's Board API: who is signed in, the board (the Agents door's live dot and spend), and
// the connections that need reconnecting (the phone's More sheet).
import { kernel, type C, type Of } from "./kernel";

export const frameApi = {
  session: () => kernel.get<Of<typeof C.SessionView>>("/api/session"),
  board: () => kernel.get<Of<typeof C.Board>>("/api/board"),
  reconnect: () => kernel.get<Of<typeof C.ReconnectBanner>>("/api/connections/banner"),
};
