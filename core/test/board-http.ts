import { boardListen, mountBoard, type BoardMountDeps } from "../src/board/index.ts";
import { startHttp, type Http, type HttpOptions } from "../src/http/index.ts";

// A listener with only the Board on it, for the board's own flow tests (the runtime composes the real one).
export function boardHttp(d: BoardMountDeps & { listen: HttpOptions }): Http {
  const { listen, ...deps } = d;
  const http = startHttp(boardListen(listen));
  mountBoard(http, deps);
  return http;
}
