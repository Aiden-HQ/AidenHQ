// Slack permalinks open in the Slack app when the board knows the workspace's id (its `appHosts`); every other link opens a tab.
import { afterEach, expect, it } from "bun:test";
import { openLink, setAppHosts } from "../src/markdown";
import { slackAppLink } from "../src/slack";

afterEach(() => setAppHosts({}));

const TEAMS = { "acme.slack.com": "T012AB" };
const THREAD = "https://acme.slack.com/archives/C0ABC123/p1733650000123456";

it("turns a message permalink into a slack:// link, keeping the thread", () => {
  expect(slackAppLink(THREAD, TEAMS)).toBe("slack://channel?team=T012AB&id=C0ABC123&message=1733650000.123456&host=slack.com");
  expect(slackAppLink(`${THREAD}?thread_ts=1733640000.000100&cid=C0ABC123`, TEAMS)).toBe("slack://channel?team=T012AB&id=C0ABC123&message=1733650000.123456&thread_ts=1733640000.000100&host=slack.com");
  expect(slackAppLink("https://acme.slack.com/archives/C0ABC123", TEAMS)).toBe("slack://channel?team=T012AB&id=C0ABC123&host=slack.com");
});

it("opens an Enterprise Grid organization address and any host Slack reported, by the id it gave", () => {
  const grid = { "acme.enterprise.slack.com": "E0ORG123", "acme.chat.example.org": "T0CUS123" };
  expect(slackAppLink("https://acme.enterprise.slack.com/archives/C0ABC123/p1733650000123456", grid)).toBe("slack://channel?team=E0ORG123&id=C0ABC123&message=1733650000.123456&host=slack.com");
  expect(slackAppLink("https://acme.chat.example.org/archives/C0ABC123", grid)).toBe("slack://channel?team=T0CUS123&id=C0ABC123&host=slack.com");
});

it("leaves other links alone: an unknown host, another path, plain http", () => {
  expect(slackAppLink("https://other.slack.com/archives/C0ABC123/p1733650000123456", TEAMS)).toBeUndefined();
  expect(slackAppLink("https://acme.slack.com/team/U123", TEAMS)).toBeUndefined();
  expect(slackAppLink("http://acme.slack.com/archives/C0ABC123", TEAMS)).toBeUndefined();
  expect(slackAppLink("not a url", TEAMS)).toBeUndefined();
  expect(slackAppLink("https://acme.slack.com/archives/C0ABC123", { "acme.slack.com": "not an id" })).toBeUndefined();
  expect(slackAppLink("https://constructor.slack.com/archives/C0ABC123", TEAMS)).toBeUndefined();
});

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

it("ignores a host another connection reported", () => {
  setAppHosts({ wiki: TEAMS });
  expect(link(THREAD).getAttribute("target")).toBe("_blank");
});

it("opens the link in a tab again when the board no longer knows the workspace", () => {
  setAppHosts({ slack: TEAMS });
  setAppHosts({});
  const a = link(THREAD);
  expect(a.getAttribute("href")).toBe(THREAD);
  expect(a.getAttribute("target")).toBe("_blank");
});
