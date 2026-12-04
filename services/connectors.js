// Connector store — lets an admin paste API keys / URLs in the CRM instead of editing .env by hand.
//
//   • Values are saved in MongoDB (Settings doc "connectors"); secrets are AES-256-GCM encrypted at rest.
//   • On save they are applied to process.env + the shared `env` object immediately (no restart),
//     and (best effort) written into the backend .env file so the file stays the readable source of truth.
//   • On boot, values saved here override .env — so the configuration travels with the database.
//   • MONGO_URI is the exception: it is needed BEFORE the database is reachable, so it lives in .env only
//     and takes effect after a restart.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const env = require("../config/env");
const R = require("../config/connectorRegistry");

const DOC_KEY = "connectors";
const ENV_PATH = process.env.ENV_FILE_PATH ? path.resolve(process.env.ENV_FILE_PATH) : path.join(__dirname, "..", ".env");
const writeEnvEnabled = () => !/^(0|false|no|off)$/i.test(process.env.CONNECTORS_WRITE_ENV || "");
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || ""));

const Settings = () => require("../models").Settings; // lazy: keeps this file importable without a DB connection

// ── Encryption ──────────────────────────────────────────────────────────────
const keyCache = new Map();
function encKey() {
  const secret = process.env.CONNECTORS_ENC_KEY || env.jwtSecret;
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

// ── State ───────────────────────────────────────────────────────────────────
let stored = {};              // KEY -> { at, by }   (metadata only, for the UI)
let applied = new Set();      // keys we pushed from the DB into process.env
let decryptFailed = new Set();
let lastStamp = 0;
const bootValues = {};        // value of restart-only keys at boot, to tell when a restart is pending
const pendingRestart = new Set();
let timer = null;

const restartKeys = () => R.GROUPS.flatMap((g) => g.fields.filter((f) => f.restart || g.bootstrap).map((f) => f.key));

function refreshPending() {
  for (const k of restartKeys()) {
    if ((process.env[k] || "") !== (bootValues[k] || "")) pendingRestart.add(k); else pendingRestart.delete(k);
  }
}

async function readDoc() { return Settings().findOne({ key: DOC_KEY }).lean(); }

function applyDoc(doc, { first = false } = {}) {
  const values = {}, meta = {}, failed = new Set();
  for (const [k, it] of Object.entries(doc?.value?.items || {})) {
    const field = R.getField(k);
    if (!field || R.groupOfField(k).bootstrap) continue; // unknown/stale keys and .env-only keys are never taken from the DB
    try { values[k] = it.enc ? decrypt(it.v) : String(it.v ?? ""); meta[k] = { at: it.at, by: it.by }; }
    catch { failed.add(k); }
  }
  for (const k of applied) if (!(k in values) && !failed.has(k)) delete process.env[k]; // removed by another instance
  applied = new Set([...Object.keys(values), ...[...failed].filter((k) => applied.has(k))]); // an unreadable value never wipes a working one
  for (const [k, val] of Object.entries(values)) {
    if (first && process.env[k] !== undefined && process.env[k] !== val) console.log(`ℹ️  Connector ${k}: using the value saved in the CRM (overrides .env)`);
    process.env[k] = val;
  }
  stored = meta;
  decryptFailed = failed;
  if (failed.size) console.warn(`⚠️  Could not decrypt saved connector value(s): ${[...failed].join(", ")} — was CONNECTORS_ENC_KEY / JWT_SECRET changed? Re-enter them in Settings → Connectors.`);
  env.reload();
  lastStamp = doc?.updatedAt ? +new Date(doc.updatedAt) : 0;
}

async function init() {
  applyDoc(await readDoc(), { first: true });
  for (const k of restartKeys()) bootValues[k] = process.env[k] || "";
  // Other backend instances (scale-out) pick up changes within a minute.
  timer = setInterval(async () => {
    try {
      const d = await Settings().findOne({ key: DOC_KEY }).select("updatedAt").lean();
      if ((d?.updatedAt ? +new Date(d.updatedAt) : 0) !== lastStamp) applyDoc(await readDoc());
    } catch (e) { console.error("connector refresh failed:", e.message); }
  }, 60 * 1000);
  timer.unref();
  console.log(`🔌 Connectors loaded (${applied.size} saved value${applied.size === 1 ? "" : "s"}; .env write-through ${writeEnvEnabled() ? "on" : "off"})`);
}

// ── .env file writer ────────────────────────────────────────────────────────
// Only the lines for the keys being changed are touched; comments, ordering and every unrelated line
// (including ones this CRM does not know about) are preserved byte for byte.
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function formatEnvValue(val) {
  if (/^[A-Za-z0-9_@%+=:,./\-?&~]*$/.test(val)) return val;                 // safe unquoted
  if (!val.includes("'")) return `'${val}'`;                                // dotenv keeps single-quoted values literal
  if (!val.includes('"') && !/\\[nr]/.test(val)) return `"${val}"`;
  if (!val.includes("`")) return "`" + val + "`";
  throw new Error("That value mixes quote characters in a way .env cannot store safely");
}

function applyEnvUpdates(text, updates) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const found = {};
  lines.forEach((ln, i) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][\w.\-]*)\s*=(.*)$/.exec(ln);
    if (!m || !(m[1] in updates)) return;
    const rest = m[2].trim();
    const q = rest[0];
    if ((q === "'" || q === '"' || q === "`") && rest.lastIndexOf(q) === 0) throw new Error(`${m[1]} in the .env file spans several lines — edit it by hand`);
    (found[m[1]] ||= []).push(i);
  });
  const drop = new Set(), replace = new Map(), append = [];
  for (const [k, val] of Object.entries(updates)) {
    const at = found[k] || [];
    if (val === null) { at.forEach((i) => drop.add(i)); continue; }
    const line = `${k}=${formatEnvValue(val)}`;
    if (at.length) { replace.set(at[at.length - 1], line); at.slice(0, -1).forEach((i) => drop.add(i)); } // dotenv honours the last duplicate
    else append.push(line);
  }
  const out = [];
  lines.forEach((ln, i) => { if (drop.has(i)) return; out.push(replace.has(i) ? replace.get(i) : ln); });
  if (append.length) {
    while (out.length && out[out.length - 1] === "") out.pop();
    if (!out.some((l) => l.includes("Managed by CRM Settings"))) out.push("", "# ── Managed by CRM Settings → Connectors ──");
    out.push(...append);
  }
  if (out[out.length - 1] !== "") out.push("");
  return out.join(eol);
}

let backedUp = false;
function writeEnvFile(updates) {
  if (!Object.keys(updates).length) return { written: true, unchanged: true, path: ENV_PATH };
  if (!writeEnvEnabled()) return { written: false, disabled: true };
  try {
    let text = "";
    try { text = fs.readFileSync(ENV_PATH, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
    const next = applyEnvUpdates(text, updates);
    if (next === text) return { written: true, unchanged: true, path: ENV_PATH };
    if (text && !backedUp) { fs.copyFileSync(ENV_PATH, `${ENV_PATH}.bak`); backedUp = true; } // one safety copy per server run
    const tmp = `${ENV_PATH}.tmp`;
    fs.writeFileSync(tmp, next, { mode: 0o600 });
    try { fs.renameSync(tmp, ENV_PATH); } catch { fs.writeFileSync(ENV_PATH, next); try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
    return { written: true, path: ENV_PATH };
  } catch (e) {
    const code = e.code === "EACCES" || e.code === "EPERM" || e.code === "EROFS" ? "the file is read-only here (common on cloud hosts — use your host's environment-variable settings for this value)" : e.message;
    return { written: false, error: `Could not update .env: ${code}` };
  }
}

// ── Reading / presenting ────────────────────────────────────────────────────
const effective = (key) => process.env[key] || "";

function mask(val) {
  if (!val) return "";
  if (/^mongodb(\+srv)?:\/\//i.test(val)) {
    // Hosts / database names never contain "@", so the LAST "@" before the options marks the end of the credentials —
    // even when the password itself holds a raw "@" or "/" (invalid, but commonly pasted).
    const start = val.indexOf("://") + 3;
    const q = val.indexOf("?", start);
    const head = val.slice(start, q === -1 ? undefined : q);
    const at = head.lastIndexOf("@");
    const colon = head.indexOf(":");
    if (at > -1 && colon > -1 && colon < at) return val.slice(0, start) + head.slice(0, colon + 1) + "••••••••" + val.slice(start + at);
    return val.slice(0, start) + "••••••••";
  }
  return "••••••••" + (val.length >= 20 ? val.slice(-4) : "");
}

function statusOf(group) {
  const req = group.fields.filter((f) => f.required);
  const filled = req.filter((f) => effective(f.key)).length;
  let status = !req.length ? "ready" : filled === req.length ? "connected" : filled ? "partial" : "empty";
  if (group.enabledKey && status === "connected" && !truthy(effective(group.enabledKey))) status = "disabled";
  return status;
}

function groupView(group) {
  return {
    id: group.id, title: group.title, description: group.description, icon: group.icon, docsUrl: group.docsUrl || "",
    bootstrap: !!group.bootstrap, testable: !!group.test, webhook: !!group.webhook, leadApi: !!group.lead, maps: !!group.maps,
    status: statusOf(group),
    decryptError: group.fields.some((f) => decryptFailed.has(f.key)),
    fields: group.fields.map((f) => {
      const val = effective(f.key);
      return {
        key: f.key, label: f.label, type: f.type, secret: !!f.secret, required: !!f.required, advanced: !!f.advanced,
        restart: !!(f.restart || group.bootstrap), generate: f.generate || "", help: f.help || "", placeholder: f.placeholder || "",
        isSet: !!val, source: stored[f.key] ? "crm" : val ? "env" : "none",
        value: f.secret ? "" : val, masked: f.secret ? mask(val) : "",
        restartPending: pendingRestart.has(f.key),
        updatedAt: stored[f.key]?.at || null, updatedBy: stored[f.key]?.by || null,
      };
    }),
  };
}

const catalog = () => R.GROUPS.map(groupView);
const meta = () => ({
  envFile: { enabled: writeEnvEnabled(), path: ENV_PATH, exists: fs.existsSync(ENV_PATH) },
  encryption: encryptionSource(),
  publicUrl: env.publicUrl,
  webhookUrl: `${env.publicUrl}/webhooks/meta`,
  leadApiUrl: `${env.publicUrl}/api/public/leads`,
  restartPending: [...pendingRestart],
});

// ── Validation ──────────────────────────────────────────────────────────────
function normalize(field, raw) {
  let s = String(raw ?? "").trim().replace(/^(['"`])([\s\S]*)\1$/, "$2").trim(); // tolerate values pasted with quotes
  if (/[\r\n\0]/.test(s)) return { error: "Must be a single line" };
  if (s.length > 4096) return { error: "Too long" };
  if (!s) return { value: "" };
  if (field.type === "boolean") { if (!/^(true|false)$/i.test(s)) return { error: "Must be true or false" }; s = s.toLowerCase(); }
  if (field.type === "number" && !Number.isFinite(Number(s))) return { error: "Must be a number" };
  if (field.type === "weekdays") s = s.replace(/\s+/g, "");
  if (field.key === "CORS_ORIGINS") s = s.split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean).join(",");
  if (field.key === "PUBLIC_URL" || field.key === "ATTENDANCE_PUBLIC_URL") s = s.replace(/\/+$/, "");
  const bad = field.validate ? field.validate(s) : null;
  return bad ? { error: bad } : { value: s };
}

// ── Saving ──────────────────────────────────────────────────────────────────
// values: { KEY: "text" }   clear: ["KEY", …]
// Secrets left blank are "unchanged"; use `clear` to remove one. Non-secret blanks clear the value.
function plan(group, values = {}, clear = []) {
  const errors = {}, set = {}, del = new Set();
  const fields = new Map(group.fields.map((f) => [f.key, f]));
  for (const k of clear) { if (fields.has(k)) del.add(k); }
  for (const [k, raw] of Object.entries(values || {})) {
    const f = fields.get(k);
    if (!f) { errors[k] = "Unknown field"; continue; }
    if (typeof raw !== "string") { errors[k] = "Must be text"; continue; }
    const n = normalize(f, raw);
    if (n.error) { errors[k] = n.error; continue; }
    if (!n.value) { if (!f.secret) del.add(k); continue; }
    set[k] = n.value; del.delete(k);
  }
  return { set, del: [...del], errors };
}

async function save(group, { set, del }, username) {
  const keys = [...Object.keys(set), ...del];
  const updates = { ...set, ...Object.fromEntries(del.map((k) => [k, null])) };

  if (group.bootstrap) {
    // .env-only (the database may not even be reachable with the old value)
    const r = writeEnvFile(updates);
    if (!r.written) throw Object.assign(new Error(r.disabled ? "Writing the .env file is switched off (CONNECTORS_WRITE_ENV=false), so this value cannot be saved from the CRM. Set MONGO_URI in your hosting environment instead." : r.error), { status: 409 });
    for (const [k, val] of Object.entries(updates)) { if (val === null) delete process.env[k]; else process.env[k] = val; }
    refreshPending();
    console.log(`🔧 Connector "${group.id}" updated by ${username}: ${keys.join(", ")} (restart required)`);
    return { envFile: r, restartRequired: true };
  }

  const S = Settings();
  try { await S.updateOne({ key: DOC_KEY }, { $setOnInsert: { value: { items: {} }, updatedBy: username } }, { upsert: true }); }
  catch (e) { if (e.code !== 11000) throw e; } // another request created it first
  const $set = {}, $unset = {};
  const fields = new Map(group.fields.map((f) => [f.key, f]));
  for (const [k, val] of Object.entries(set)) $set[`value.items.${k}`] = { v: fields.get(k).secret ? encrypt(val) : val, enc: !!fields.get(k).secret, at: new Date().toISOString(), by: username };
  for (const k of del) $unset[`value.items.${k}`] = "";
  const op = {};
  if (Object.keys($set).length) op.$set = { ...$set, updatedBy: username };
  if (Object.keys($unset).length) op.$unset = $unset;
  if (Object.keys(op).length) await S.updateOne({ key: DOC_KEY }, op);

  for (const k of del) delete process.env[k];          // cleared ⇒ unset everywhere (DB, .env and memory)
  applyDoc(await readDoc());
  refreshPending();
  const envFile = writeEnvFile(updates);
  const restartRequired = keys.some((k) => pendingRestart.has(k));
  console.log(`🔧 Connector "${group.id}" updated by ${username}: ${keys.join(", ")}${restartRequired ? " (restart required for some)" : ""}`);
  return { envFile, restartRequired };
}

module.exports = { init, catalog, groupView, meta, plan, save, normalize, effective, encryptionSource, ENV_PATH, truthy, writeEnvFile, writeEnvEnabled, _test: { applyEnvUpdates, formatEnvValue, encrypt, decrypt, mask } };
