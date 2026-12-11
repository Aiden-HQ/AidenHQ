import type { Expected } from "./source-suite.ts";

// What the Graph scenario `graph-live` (modules/microsoft/test/tapes) leaves: Microsoft has no tables, so the events are the
// whole result. The tape holds Inbox A1 (a person's mail), A2 (list mail, cc only), A3 (removed), A4 (older than the connect),
// A5 (a draft); Sent Items S1 (the owner's own mail) and S2 (an agent's send, carrying the send header); OneDrive F1 and F2.
// Each id is `msg:`/`file:` and the first 40 hex of sha256 over the owner's address, the item id (and the file's tag) joined by NUL.
export const expectedMicrosoft: Expected = {
  rows: {},
  events: [
    "microsoft_365:msg:20c9d694948253550fad77ae90eef4af70da3473", // A1
    "microsoft_365:msg:ad2f17850b125e257b26e8e4f7e1d4055671a74e", // A2
    "microsoft_365:msg:b4cfb1cfb9df84d664fcb36148df2a2668af9d50", // S1
    "microsoft_365:file:0023992ab92dd958ae31cde3991f83db34d48eb8", // F1
    "microsoft_365:file:b93233b09ff9db1bf77192103c65b64cd010236a", // F2
  ],
};
