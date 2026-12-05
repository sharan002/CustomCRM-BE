const jwt = require("jsonwebtoken");
const env = require("../config/env");
const { User } = require("../models");
const tenancy = require("../services/tenancy");

// The token carries the workspace id (tid) so every later request is routed to the right workspace database.
function signToken(user, extra = {}, { expiresIn = "12h" } = {}) {
  const t = tenancy.currentTenant();
  return jwt.sign({ id: String(user._id), username: user.username, role: user.role, ...(t ? { tid: t.id } : {}), ...extra }, env.jwtSecret, { expiresIn });
}

// Verifies the Bearer token and loads the user so deactivated accounts lose access at once.
async function auth(req, res, next) {
  try {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : req.query?.token;
    if (!token) return res.status(401).json({ success: false, message: "Authentication required" });
    const payload = jwt.verify(token, env.jwtSecret);
    // A workspace token only works in its own workspace (tokens from before SaaS mode belong to the legacy one).
    const t = tenancy.currentTenant();
    const legacy = tenancy.legacyTenant();
    if (payload.scope === "platform" || !t || (payload.tid || legacy?.id) !== t.id) {
      return res.status(401).json({ success: false, message: "Session expired or invalid" });
    }
    const user = await User.findById(payload.id).lean();
    if (!user || user.active === false || user.role === "employee") return res.status(401).json({ success: false, message: "Account not available" });
    req.user = { id: String(user._id), username: user.username, role: user.role, phone: user.userNumber, email: user.useremail, ...(payload.imp ? { impersonatedBy: payload.imp } : {}) };
    next();
  } catch (e) {
    return res.status(401).json({ success: false, message: "Session expired or invalid" });
  }
}

const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user?.role) ? next() : res.status(403).json({ success: false, message: "You do not have access to this" });

const requireAdmin = requireRole("admin");

// Simple in-memory limiter (per ip+key) for the login endpoint.
const hits = new Map();
function rateLimit({ windowMs = 15 * 60 * 1000, max = 20, key = (req) => req.ip } = {}) {
  return (req, res, next) => {
    const k = key(req);
    const now = Date.now();
    const rec = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (rec.length >= max) return res.status(429).json({ success: false, message: "Too many attempts. Try again later." });
    rec.push(now);
    hits.set(k, rec);
    next();
  };
}

module.exports = { auth, requireRole, requireAdmin, signToken, rateLimit };
