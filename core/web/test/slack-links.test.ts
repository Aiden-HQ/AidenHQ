// Slack permalinks open in the Slack app when the board knows the workspace's id (its `appHosts`); every other link opens a tab.
import { afterEach, expect, it } from "bun:test";
import { openLink, setAppHosts } from "../src/markdown";

afterEach(() => setAppHosts({}));

const TEAMS = { "acme.slack.com": "T012AB" };
const THREAD = "https://acme.slack.com/archives/C0ABC123/p1733650000123456";

const link = (href: string) => {
  const a = document.createElement("a");
  a.setAttribute("href", href);
  openLink(a);
  return a;
};

it("opens a Slack permalink in the app once the board has the workspace, and any other link in a tab", () => {
  setAppHosts({ slack: TEAMS });
  const a = link(THREAD);
  expect(a.getAttribute("href")).toBe("slack://channel?team=T012AB&id=C0ABC123&message=1733650000.123456&host=slack.com");
  expect(a.getAttribute("title")).toBe(THREAD);
  expect(a.getAttribute("target")).toBeNull();
  const b = link("https://example.com/archives/C0ABC123");
  expect(b.getAttribute("target")).toBe("_blank");
  expect(link("#/t/WOR-1").getAttribute("target")).toBeNull();
});
