import type { Expected } from "./source-suite.ts";

// What the Drive scenario in modules/google/test/source.test.ts leaves: it lists a document (owner Ann, last edited by Bo, in
// folder fold1, version 5) and a trashed one, and Drive has no other change. Written from that scenario, never from the declaration.
export const expectedGoogleDocs: Expected = {
  rows: {
    doc: { n: 2, has: [
      {"source": "drive", "account": "acct", "doc_id": "d1", "title": "Plan", "mime_type": "application/vnd.google-apps.document", "url": "https://docs.google.com/document/d/d1", "container": "fold1", "owner_email": "ann@corp.test", "owner_name": "Ann", "last_modified_by": "bo@corp.test", "created_at_src": "2030-05-01T00:00:00.000Z", "source_updated_at": "2030-05-30T01:00:00.000Z", "revision": "5", "trashed": false},
      {"source": "drive", "account": "acct", "doc_id": "d2", "title": "Old", "url": "https://drive.google.com/open?id=d2", "owner_email": null, "last_modified_by": null, "source_updated_at": "2030-05-25T01:00:00.000Z", "revision": "2", "trashed": true},
    ] },
  },
  events: ["google_workspace:d1:5"],
};
