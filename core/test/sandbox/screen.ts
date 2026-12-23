// The browser services' live screen as the Board's page drives it.
import { until } from "../until.ts";

/** A viewer past the RFB handshake: `click` presses the left button in the middle of the screen. */
export async function viewer(base: string, headers: Record<string, string>, name: string) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/screen?viewer=${name}`, { headers } as never);
  ws.binaryType = "arraybuffer";
  const got: number[] = [];
  let closed = false;
  ws.onmessage = (e) => void got.push(...new Uint8Array(e.data as ArrayBuffer));
  ws.onclose = () => void (closed = true);
  const read = async (bytes: number) => {
    await until("the screen", async () => closed || got.length >= bytes);
    if (got.length < bytes) throw new Error("the screen closed");
    return got.splice(0, bytes);
  };
  await read(12);
  ws.send(new TextEncoder().encode("RFB 003.008\n"));
  await read((await read(1))[0]!);
  ws.send(new Uint8Array([1]));
  await read(4);
  ws.send(new Uint8Array([1]));
  await read(24);
  const pointer = (buttons: number) => ws.send(new Uint8Array([5, buttons, 2, 128, 1, 144]));
  return {
    closed: () => closed,
    /** Moves there, then presses and releases. */
    click() {
      pointer(0);
      pointer(1);
      pointer(0);
    },
    close: () => ws.close(),
  };
}
