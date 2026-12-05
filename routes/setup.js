// First-run setup wizard API for the SaaS platform (unauthenticated by necessity — locked once the platform has an owner).
//   GET  /setup/status            what the wizard should show: needs-db | needs-admin | ready
//   POST /setup/database/test     test a MongoDB connection string (nothing is saved)
//   POST /setup/database          test → connect → save to .env (+ generate JWT_SECRET / CONNECTORS_ENC_KEY if needed)
//   POST /setup/admin             create the platform OWNER (admin panel #/admin) and sign in to the admin panel.
//                                 Customers then create their own CRM workspaces at #/signup.
const crypto = require("crypto");
const mongoose = require("mongoose");
const router = require("express").Router();
const env = require("../config/env");
const setup = require("../services/setup");
const boot = require("../services/boot");
const C = require("../services/connectors");
const T = require("../services/connectorTests");
const jwt = require("jsonwebtoken");
const { rateLimit } = require("../middleware/auth");

const models = () => require("../models");
const tenancy = require("../services/tenancy");
const rnd = (bytes) => crypto.randomBytes(bytes).toString("hex");
const weakSecret = (s) => !s || s.length < 16 || /change-me/i.test(s);
const P = () => require("../models/platform");
// Setup is finished once the platform has an owner — or when this database already holds a CRM from before
// SaaS mode (its owner can then be claimed in the admin panel without blocking the existing users).
const hasAdmin = async () => !!tenancy.legacyTenant() || !!(await P().PlatformAdmin().exists({}));
const limit = (name, max) => rateLimit({ windowMs: 15 * 60 * 1000, max, key: (req) => `setup:${name}:${req.ip}` });

let busy = false; // one state-changing setup call at a time (this process)

// Re-reads the truth from the database so a wizard left open in a tab can never act on stale state.
async function settle() {
  if (setup.phase() === "needs-admin" && (await hasAdmin())) setup.setPhase("ready");
  return setup.phase();
}

router.get("/setup/status", async (req, res) => {
  try {
    const phase = await settle();
    if (phase === "ready") return res.json({ success: true, phase, ready: true });
    res.json({
      success: true, phase, ready: false,
      needsDatabase: phase === "needs-db" || phase === "connecting",
      needsAdmin: phase === "needs-admin",
      codeRequired: setup.codeRequired(req),
      canWriteEnv: C.writeEnvEnabled(),
    });
  } catch (e) {
    console.error("setup status failed:", e.message);
    res.status(500).json({ success: false, message: "Could not read the setup state." });
  }
});

function parseUri(raw) {
  const uri = String(raw || "").trim().replace(/^(['"`])([\s\S]*)\1$/, "$2").trim();
  if (!uri) return { error: "Paste your MongoDB connection string." };
  if (/[\r\n\0]/.test(uri) || uri.length > 2048) return { error: "That does not look like a connection string." };
  if (!/^mongodb(\+srv)?:\/\/.+/i.test(uri)) return { error: "The connection string must start with mongodb:// or mongodb+srv://" };
  if (/<password>|<user>|<db_password>|<username>/i.test(uri)) return { error: "Replace <user> / <password> in the string with your real database username and password." };
  return { uri };
}

function requireDbPhase(req, res) {
  if (setup.phase() !== "needs-db") { res.status(409).json({ success: false, message: "The database is already connected." }); return false; }
  if (!setup.codeOk(req)) { res.status(403).json({ success: false, message: "Wrong setup code. It is printed in the server console when the CRM starts." }); return false; }
  return true;
}

router.post("/setup/database/test", limit("dbtest", 30), async (req, res) => {
  if (!requireDbPhase(req, res)) return;
  const p = parseUri(req.body?.uri);
  if (p.error) return res.status(400).json({ success: false, message: p.error });
  const r = await T.runTest("database", () => p.uri);
  res.json({ success: true, ok: !!r.ok, message: r.message, warnings: r.warnings || [] });
});

router.post("/setup/database", limit("db", 20), async (req, res) => {
  if (!requireDbPhase(req, res)) return;
  const p = parseUri(req.body?.uri);
  if (p.error) return res.status(400).json({ success: false, message: p.error });
  if (busy) return res.status(409).json({ success: false, message: "Setup is already running — wait a moment." });
  busy = true; setup.setPhase("connecting");
  let connected = false;
  const fail = async (status, message) => {
    if (connected) { await mongoose.disconnect().catch(() => {}); connected = false; }
    setup.setPhase("needs-db");
    return res.status(status).json({ success: false, message });
  };
  try {
    const t = await T.runTest("database", () => p.uri);
    if (!t.ok) return await fail(400, `The connection test failed: ${t.message}`);

    try { await boot.connect(p.uri); connected = true; await tenancy.init(); }
    catch (e) { return await fail(400, `Could not connect: ${String(e.message).slice(0, 200)}`); }

    const adminExists = await hasAdmin();
    const hasConnectors = !!(await P().Tenant().exists({}));

    // A brand-new installation gets strong secrets generated for it. An existing workspace never has them touched
    // (it would invalidate sessions and make saved connector secrets unreadable).
    const updates = { MONGO_URI: p.uri };
    const generated = [];
    if (!adminExists && !hasConnectors) {
      if (weakSecret(process.env.JWT_SECRET)) { updates.JWT_SECRET = rnd(32); generated.push("JWT_SECRET"); }
      if (!process.env.CONNECTORS_ENC_KEY) { updates.CONNECTORS_ENC_KEY = rnd(32); generated.push("CONNECTORS_ENC_KEY"); }
    }
    if (adminExists && env.isProd && weakSecret(process.env.JWT_SECRET)) {
      return await fail(409, "That database already has an admin, but JWT_SECRET in this server's environment is missing or weak. Set a long random JWT_SECRET (and MONGO_URI) in your hosting environment and restart.");
    }
    const w = C.writeEnvFile(updates);
    if (!w.written) {
      return await fail(409, w.disabled
        ? "This server is set to not write its .env file (CONNECTORS_WRITE_ENV=false). Set MONGO_URI in your hosting environment variables and restart instead."
        : w.error);
    }
    for (const [k, val] of Object.entries(updates)) process.env[k] = val;
    env.mongoUri = p.uri;
    if (updates.JWT_SECRET) env.jwtSecret = updates.JWT_SECRET;
    console.log(`🛠  Setup: database connected${generated.length ? `, generated ${generated.join(" + ")}` : ""}, saved to ${C.ENV_PATH}`);

    await boot.startServices();
    const phase = (await hasAdmin()) ? "ready" : "needs-admin";
    setup.setPhase(phase);
    res.json({ success: true, phase, existingWorkspace: phase === "ready", generated, warnings: t.warnings || [] });
  } catch (e) {
    console.error("setup database failed:", e);
    if (!res.headersSent) await fail(500, "Setup failed — check the server log.");
  } finally { busy = false; }
});

// ── First admin ─────────────────────────────────────────────────────────────
const COMMON = new Set(["password", "password1", "12345678", "123456789", "qwertyui", "admin123", "admin1234", "changeme123", "changeme123!", "letmein123", "welcome123"]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function checkAdmin(b = {}) {
  const username = String(b.username || "").trim();
  const email = String(b.email || "").trim().toLowerCase();
  const password = String(b.password || "");
  const company = String(b.companyName || "").trim();
  const phone = require("../services/phone").normalizePhone(b.phone);
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{2,39}$/.test(username)) return { error: "Username must be 3–40 characters (letters, numbers, space . _ -)." };
  if (!EMAIL.test(email) || email.length > 120) return { error: "Enter a valid email address." };
  if (b.phone && !/^\d{8,15}$/.test(phone)) return { error: "Enter a valid phone number (with country code if it is not a local number), or leave it empty." };
  if (password.length < 8 || password.length > 128) return { error: "Password must be 8–128 characters." };
  if (COMMON.has(password.toLowerCase()) || password.toLowerCase() === username.toLowerCase()) return { error: "That password is too easy to guess — choose another one." };
  if (company.length > 80 || /[\r\n\0]/.test(company)) return { error: "Company name is too long." };
  return { username, email, password, company, phone };
}

// The browser that is running the wizard is, by definition, the CRM front-end → allow it, and fill in the public URL.
async function rememberDeployment(req, by) {
  try {
    const ps = await tenancy.platformSettings({ fresh: true });
    const $set = {};
    const origin = req.get("origin");
    if (origin && !ps.appUrl && !tenancy.platform().appUrl) $set["value.appUrl"] = origin.replace(/\/+$/, ""); // APP_URL wins
    if (!tenancy.platform().publicUrl && req.get("host")) $set["value.publicUrl"] = `${req.protocol}://${req.get("host")}`;
    if (!Object.keys($set).length) return;
    await P().PlatformConfig().updateOne({ key: "settings" }, { $set: { ...$set, updatedBy: by } });
    tenancy.invalidateSettings();
    await tenancy.platformSettings({ fresh: true });
  } catch (e) { console.warn("⚠️  Setup: could not remember the front-end address:", e.message); }
}

router.post("/setup/admin", limit("admin", 20), async (req, res) => {
  if ((await settle()) !== "needs-admin") return res.status(409).json({ success: false, message: setup.isReady() ? "Setup is already complete — sign in instead." : "Connect the database first." });
  if (!setup.codeOk(req)) return res.status(403).json({ success: false, message: "Wrong setup code. It is printed in the server console when the CRM starts." });
  const a = checkAdmin(req.body);
  if (a.error) return res.status(400).json({ success: false, message: a.error });
  if (busy) return res.status(409).json({ success: false, message: "Setup is already running — wait a moment." });
  busy = true;
  try {
    if (await hasAdmin()) { setup.setPhase("ready"); return res.status(409).json({ success: false, message: "Setup is already complete — sign in instead." }); }
    const admin = await P().PlatformAdmin().create({
      email: a.email, name: a.username, password: await require("../services/passwords").hash(a.password), role: "owner", lastLoginAt: new Date(),
    });
    if (a.company) {
      await P().PlatformConfig().updateOne({ key: "settings" }, { $set: { "value.platformName": a.company, updatedBy: a.email } });
      tenancy.invalidateSettings();
    }
    await rememberDeployment(req, a.email);
    await P().audit(a.email, "admin.claim_owner", { ip: req.ip, details: { via: "setup wizard" } });
    setup.setPhase("ready");
    console.log(`🛠  Setup complete: platform owner ${a.email} created — open #/admin`);
    const token = jwt.sign({ scope: "platform", pid: String(admin._id), role: "owner" }, env.jwtSecret, { expiresIn: "8h" });
    res.json({ success: true, platformToken: token, admin: admin.toJSON() });
  } catch (e) {
    console.error("setup admin failed:", e);
    const dup = e && e.code === 11000;
    res.status(dup ? 409 : 500).json({ success: false, message: dup ? "That admin already exists." : "Could not create the owner account — check the server log." });
  } finally { busy = false; }
});

module.exports = router;
