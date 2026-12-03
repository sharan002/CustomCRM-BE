// `npm run check` — syntax-checks every backend file without starting the server.
const { execFileSync } = require("child_process");
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
let bad = 0;
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    if (f === "node_modules" || f.startsWith(".")) continue;
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (p.endsWith(".js")) { try { execFileSync(process.execPath, ["--check", p], { stdio: "pipe" }); } catch (e) { bad++; console.error("✗", path.relative(root, p), "\n", String(e.stderr)); } }
  }
})(root);
console.log(bad ? `${bad} file(s) failed` : "✓ all files OK");
process.exit(bad ? 1 : 0);
