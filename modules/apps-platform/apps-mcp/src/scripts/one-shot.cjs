// The request arrives as the path of a read-only file when the platform mounts one (docker run cannot deliver stdin
// through the socket proxy's hijacked attach), and on stdin otherwise (a hosted render Job, or a direct `node -e`).
const request = () => {
  const file = process.argv[1];
  if (file) return Promise.resolve(require("node:fs").readFileSync(file, "utf8"));
  return new Promise((ok) => { let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => ok(s)); });
};
