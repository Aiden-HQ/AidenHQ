// The request arrives as the path of a read-only file when the platform mounts one (docker run cannot carry stdin through the
// socket proxy's hijacked attach), and on stdin otherwise (a hosted render Job, or a direct `node -e`).
const request = () => {
  const file = process.argv[1];
  if (file) return Promise.resolve(require("node:fs").readFileSync(file, "utf8"));
  return new Promise((ok) => { let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => ok(s)); });
};
// When the platform mounts an answer file (AIDENHQ_ONE_SHOT_ANSWER), the helper's whole answer is written there, because an
// attached stdout never comes back through the socket proxy either. Each script writes exactly one JSON value to stdout, so
// redirecting it keeps every script unchanged; stderr still reaches the run untouched. A script that exits from its write
// callback writes synchronously here first, so the answer is already on disk when the process ends.
const answer = process.env.AIDENHQ_ONE_SHOT_ANSWER;
if (answer) process.stdout.write = (chunk, encoding, callback) => {
  require("node:fs").appendFileSync(answer, chunk);
  if (typeof encoding === "function") encoding();
  else if (callback) callback();
  return true;
};
