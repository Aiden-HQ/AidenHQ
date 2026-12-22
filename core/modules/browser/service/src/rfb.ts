// What a viewer sends to the screen (RFB client messages, RFC 6143 and the common extensions), split into whole messages so that
// pointer, key and clipboard input passes only from the viewer in control. Everything the screen sends goes to viewers as is.

const MAX_MESSAGE = 1 << 20;
/** The pseudo-encoding that makes a pointer event one byte longer: never offered to the screen. */
const EXTENDED_MOUSE_BUTTONS = -316;

/** The viewer's next message: its length, or null until enough bytes are in to know it. Throws on one this does not know. */
function length(b: Buffer): number | null {
  const need = (n: number, total: () => number) => (b.length < n ? null : total());
  switch (b[0]) {
    case 0: return 20; // SetPixelFormat
    case 2: return need(4, () => 4 + 4 * b.readUInt16BE(2)); // SetEncodings
    case 3: return 10; // FramebufferUpdateRequest
    case 4: return 8; // KeyEvent
    case 5: return 6; // PointerEvent
    case 6: return need(8, () => 8 + Math.abs(b.readInt32BE(4))); // ClientCutText, negative for the extended clipboard
    case 150: return 10; // EnableContinuousUpdates
    case 248: return need(9, () => 9 + b[8]!); // Fence
    case 250: return 4; // xvp
    case 251: return need(8, () => 8 + 16 * b[6]!); // SetDesktopSize
    case 255: return need(2, () => { // QEMU: only its key event
      if (b[1] !== 0) throw new Error("an unknown QEMU message");
      return 12;
    });
    default: throw new Error(`an unknown message ${b[0]}`);
  }
}

const INPUT = new Set([4, 5, 6, 255]);
/** The screen keeps one size for every viewer, and no viewer shuts it down. */
const NEVER = new Set([250, 251]);

function withoutExtendedButtons(m: Buffer): Buffer {
  const kept: number[] = [];
  for (let i = 4; i < m.length; i += 4) if (m.readInt32BE(i) !== EXTENDED_MOUSE_BUTTONS) kept.push(m.readInt32BE(i));
  const out = Buffer.alloc(4 + 4 * kept.length);
  out[0] = 2;
  out.writeUInt16BE(kept.length, 2);
  kept.forEach((e, i) => out.writeInt32BE(e, 4 + 4 * i));
  return out;
}

/** One viewer's stream: bytes in as they arrive, the bytes to pass on out. `controls` is asked per input message. */
export function viewerFilter(controls: () => boolean): (chunk: Buffer) => Buffer {
  let pending = Buffer.alloc(0);
  // The handshake, with no authentication on the unix socket: protocol version, chosen security type, ClientInit.
  const handshake = [12, 1, 1];
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const out: Buffer[] = [];
    for (;;) {
      const size: number | null = handshake[0] ?? (pending.length ? length(pending) : null);
      if (size !== null && size > MAX_MESSAGE) throw new Error("a message too large");
      if (size === null || pending.length < size) return Buffer.concat(out);
      const m = pending.subarray(0, size);
      pending = pending.subarray(size);
      // An older version sends no security choice, which would shift every later message past this filter.
      if (handshake.length === 3 && !/^RFB 003\.00[78]\n$/.test(m.toString("latin1"))) throw new Error("an unsupported RFB version");
      if (handshake.shift() !== undefined) out.push(m);
      else if (NEVER.has(m[0]!) || (INPUT.has(m[0]!) && !controls())) continue;
      else out.push(m[0] === 2 ? withoutExtendedButtons(m) : m);
    }
  };
}
