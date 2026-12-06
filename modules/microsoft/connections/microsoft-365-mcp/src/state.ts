// The service's own durable state in /state: the feeds' delta links, the message ids already posted, and the tokens of agent sends.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface FeedState {
  /** The signed-in mailbox's address (the events' resource), read from /me after each new sign-in. */
  account?: string;
  /** Graph's delta link per mail folder, and for the drive. */
  delta: Record<string, string>;
  /** Per mail folder, when it was first read (ISO): older mail is history, never posted. */
  cutoff: Record<string, string>;
  /** Message ids already posted, newest last, bounded. */
  seen: string[];
  /** X-AidenHQ-Token values of agent sends, newest last, bounded: mail carrying one is the agent's own and never an event. */
  tokens: string[];
  /** When the last mail poll finished (epoch ms): a lost delta link re-reads from shortly before it. */
  lastPoll?: number;
  /** When the last drive poll finished (epoch ms): a lost delta link re-lists the drive for changes since shortly before it. */
  lastDrivePoll?: number;
}

const SEEN_MAX = 5000, TOKENS_MAX = 1000;

export class State {
  private readonly file: string;
  data: FeedState;
  constructor(dir: string) {
    this.file = join(dir, "feed.json");
    this.data = existsSync(this.file) ? { delta: {}, cutoff: {}, seen: [], tokens: [], ...(JSON.parse(readFileSync(this.file, "utf8")) as Partial<FeedState>) } : { delta: {}, cutoff: {}, seen: [], tokens: [] };
  }
  save() {
    this.data.seen = this.data.seen.slice(-SEEN_MAX);
    this.data.tokens = this.data.tokens.slice(-TOKENS_MAX);
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  /** Records an agent send's token before the send is attempted, so its copy in Sent Items is recognised however the send ends. */
  addToken(token: string) {
    this.data.tokens.push(token);
    this.save();
  }
  /** Forgets the account, its delta links, cutoffs and seen ids: a different mailbox signed in. */
  reset(account: string) {
    this.data = { delta: {}, cutoff: {}, seen: [], tokens: this.data.tokens, account };
    this.save();
  }
}
