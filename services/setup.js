// First-run setup wizard (backend half).
//
//   needs-db     no MONGO_URI configured  → the wizard asks for the database connection string
//   connecting   a database URL is being tested / connected (internal, blocks concurrent calls)
//   needs-admin  database connected but no admin account exists yet → the wizard creates the first admin
//   ready        normal operation — the setup endpoints are locked for good
//
// Existing installations are unaffected: MONGO_URI set + an admin in the database ⇒ "ready" from the first request.
// The setup endpoints are unauthenticated by nature (nobody can log in yet), so on any non-local/production host they
// additionally require a one-time SETUP CODE that is printed in the server console (or pinned with SETUP_CODE).
const crypto = require("crypto");
const env = require("../config/env");

const state = { phase: "booting", code: null };

const phase = () => state.phase;
const isReady = () => state.phase === "ready";
const setPhase = (p) => { state.phase = p; };

// A request counts as "local" only outside production, from the loopback interface and without proxy headers.
function isLocal(req) {
  if (env.isProd || process.env.SETUP_CODE) return false;
  const ip = String(req.socket?.remoteAddress || "");
  return /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip) && !req.headers["x-forwarded-for"];
}
const codeRequired = (req) => !isLocal(req);

function ensureCode() {
  if (!state.code) state.code = process.env.SETUP_CODE || `${crypto.randomBytes(2).toString("hex")}-${crypto.randomBytes(2).toString("hex")}`.toUpperCase();
  return state.code;
}

function codeOk(req) {
  if (!codeRequired(req)) return true;
  const given = String(req.body?.code || req.get("x-setup-code") || "").trim().toUpperCase();
  const want = ensureCode().toUpperCase();
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Blocks the rest of the API until setup is finished (keeps requests from hanging on a database that is not there yet).
function gate(req, res, next) {
  if (state.phase === "ready" || req.method === "OPTIONS") return next();
  if (req.path === "/health" || req.path.startsWith("/setup")) return next();
  res.status(503).json({ success: false, setupRequired: true, phase: state.phase, message: "Setup is not finished yet. Open the CRM in your browser to complete it." });
}

function announce(port) {
  const code = ensureCode();
  console.log("");
  console.log("🛠  FIRST-TIME SETUP — open the CRM in your browser to connect the database and create the admin account.");
  console.log(`    Setup code (needed when not on this machine / in production): ${code}`);
  console.log(`    API listening on port ${port}`);
  console.log("");
}

module.exports = { phase, isReady, setPhase, isLocal, codeRequired, codeOk, ensureCode, gate, announce };
