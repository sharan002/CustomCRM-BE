// AES-256-GCM encryption for secrets stored in MongoDB (workspace connectors, platform settings).
// Key: CONNECTORS_ENC_KEY (recommended) or JWT_SECRET. Never change it once secrets are saved.
const crypto = require("crypto");

const keyCache = new Map();
function encKey() {
  const secret = process.env.CONNECTORS_ENC_KEY || require("../config/env").jwtSecret;
  if (!secret) throw new Error("No encryption key available (set CONNECTORS_ENC_KEY or JWT_SECRET)");
  if (!keyCache.has(secret)) keyCache.set(secret, crypto.scryptSync(secret, "generic-crm/connectors/v1", 32));
  return keyCache.get(secret);
}
const encryptionSource = () => (process.env.CONNECTORS_ENC_KEY ? "CONNECTORS_ENC_KEY" : "JWT_SECRET");

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const ct = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${ct.toString("base64")}`;
}
function decrypt(blob) {
  const [ver, iv, tag, ct] = String(blob).split(":");
  if (ver !== "v1" || !iv || !tag || !ct) throw new Error("Unrecognised ciphertext");
  const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8");
}
const tryDecrypt = (blob) => { if (!blob) return ""; try { return decrypt(blob); } catch { return ""; } };

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
// Per-workspace secret derived from the server key (used where a workspace needs a secret it never has to type).
const derived = (purpose, id) => crypto.createHmac("sha256", encKey()).update(`${purpose}:${id}`).digest("hex").slice(0, 40);
const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString("base64url");

module.exports = { encrypt, decrypt, tryDecrypt, encryptionSource, sha256, derived, randomToken };
