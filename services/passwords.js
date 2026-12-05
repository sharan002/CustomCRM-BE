// Password hashing (bcrypt). Accounts created before SaaS mode stored plain text: those still sign in, and their
// password is re-saved as a hash on the first successful login.
const crypto = require("crypto");
const bcrypt = require("bcryptjs");

const ROUNDS = 10;
const isHash = (s) => /^\$2[aby]\$\d{2}\$.{53}$/.test(String(s || ""));
const hash = (plain) => bcrypt.hash(String(plain), ROUNDS);

async function verify(stored, given) {
  if (!stored || typeof given !== "string") return false;
  if (isHash(stored)) return bcrypt.compare(given, stored);
  const a = Buffer.from(String(stored)), b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const COMMON = new Set(["password", "password1", "12345678", "123456789", "qwertyui", "admin123", "admin1234", "changeme123", "changeme123!", "letmein123", "welcome123", "qwerty123", "11111111", "abcd1234"]);
function strengthError(password, { username = "", email = "" } = {}) {
  const p = String(password || "");
  if (p.length < 8 || p.length > 128) return "Password must be 8–128 characters.";
  const low = p.toLowerCase();
  if (COMMON.has(low) || low === String(username).toLowerCase() || low === String(email).toLowerCase()) return "That password is too easy to guess — choose another one.";
  return null;
}

module.exports = { isHash, hash, verify, strengthError };
