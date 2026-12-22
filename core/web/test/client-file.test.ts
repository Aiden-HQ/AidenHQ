import { expect, test } from "bun:test";
import { readClientFile } from "../src/client-file";

const BOARD = "https://board.example/google/callback";
const web = (redirects: string[]) => JSON.stringify({ web: { client_id: "id.apps", client_secret: "shh", redirect_uris: redirects } });

test("a Web application client that lists the board's address gives its two values", () => {
  expect(readClientFile(web(["https://other.example", BOARD]), BOARD)).toEqual({ id: "id.apps", secret: "shh" });
});

test("a Desktop file, a client without the board's address and a file that is no client are refused in words", () => {
  const why = (text: string) => {
    const r = readClientFile(text, BOARD);
    return "wrong" in r ? r.wrong : "";
  };
  expect(why(JSON.stringify({ installed: { client_id: "id", client_secret: "s" } }))).toContain("Desktop app");
  expect(why(web(["https://other.example"]))).toContain("board's address");
  expect(why("not json")).toContain("Web application");
});
