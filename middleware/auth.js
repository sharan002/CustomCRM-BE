const jwt = require("jsonwebtoken");
const env = require("../config/env");
const { User } = require("../models");

function signToken(user) {
  return jwt.sign({ id: String(user._id), username: user.username, role: user.role }, env.jwtSecret, { expiresIn: "12h" });
}

// Verifies the Bearer token and loads the user so deactivated accounts lose access at once.
async function auth(req, res, next) {
  try {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : req.query?.token;
    if (!token) return res.status(401).json({ success: false, message: "Authentication required" });
    const payload = jwt.verify(token, env.jwtSecret);
    const user = await User.findById(payload.id).lean();
    if (!user || user.active === false || user.role === "employee") return res.status(401).json({ success: false, message: "Account not available" });
    req.user = { id: String(user._id), username: user.username, role: user.role, phone: user.userNumber, email: user.useremail };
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
