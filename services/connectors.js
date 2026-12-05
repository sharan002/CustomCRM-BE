// Connector store — each workspace's admin pastes its own API keys / IDs in Settings → Connectors.
//
//   • Values are saved in the WORKSPACE's own database (Settings doc "connectors"); secrets are AES-256-GCM encrypted.
//   • They are cached per workspace and handed to config/tenantEnv through the request context — they never touch
//     process.env or the server's .env file, so one workspace can never read or use another's credentials.
//   • Platform-level values (database, public domain, allowed origins, file storage, shared AI / Meta app) are managed
//     in the admin panel (#/admin → Platform settings) or the server's .env — never by a workspace.
//   • After every save the workspace's webhook routing (phone number / page / verify token / lead key) is refreshed,
//     so the shared endpoints on the platform domain deliver events to the right workspace.
const fs = require("fs");
const path = require("path");
const env = require("../config/env");
const R = require("../config/connectorRegistry");
const tenv = require("../config/tenantEnv");
const tenancy = require("./tenancy");
const box = require("./secretBox");

const { encrypt, decrypt, encryptionSource } = box;
const DOC_KEY = "connectors";
const ENV_PATH = process.env.ENV_FILE_PATH ? path.resolve(process.env.ENV_FILE_PATH) : path.join(__dirname, "..", ".env");
const writeEnvEnabled = () => !/^(0|false|no|off)$/i.test(process.env.CONNECTORS_WRITE_ENV || "");
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || ""));

const Settings = () => require("../models").Settings; // lazy: keeps this file importable without a DB connection
async function readDoc() { return Settings().findOne({ key: DOC_KEY }).lean(); }

// ── Per-workspace cache ─────────────────────────────────────────────────────
const tenantStates = new Map(); // tenantId -> { values, stored, failed, at }
const TTL = 30 * 1000;

function decodeDoc(doc) {
  const values = {}, meta = {}, failed = new Set();
  for (const [k, it] of Object.entries(doc?.value?.items || {})) {
    if (!R.getField(k) || tenv.PLATFORM_KEYS.has(k)) continue; // unknown / platform-level keys are never taken from a workspace
    try { values[k] = it.enc ? decrypt(it.v) : String(it.v ?? ""); meta[k] = { at: it.at, by: it.by }; }
    catch { failed.add(k); }
  }
  return { values, stored: meta, failed };
}

async function loadTenantConfig(tenant, { force = false } = {}) {
  const cur = tenantStates.get(tenant.id);
  if (!force && cur && Date.now() - cur.at < TTL) return cur.values;
  const doc = await tenancy.als.run({ tenant, config: null }, () => readDoc());
  const st = { ...decodeDoc(doc), at: Date.now() };
  if (st.failed.size) console.warn(`⚠️  Workspace ${tenant.slug}: could not decrypt ${[...st.failed].join(", ")} — was CONNECTORS_ENC_KEY / JWT_SECRET changed? Re-enter them in Connectors.`);
  tenantStates.set(tenant.id, st);
  return st.values;
}
tenancy.setConfigLoader((t) => loadTenantConfig(t));

const current = () => {
  const t = tenancy.currentTenant();
  if (!t) throw Object.assign(new Error("No workspace selected"), { status: 400 });
  return t;
};
const stateNow = () => {
  const st = tenantStates.get(current().id);
  return { stored: st?.stored || {}, failed: st?.failed || new Set(), own: st?.values || {} };
};

// Which connectors / fields a workspace sees: platform-managed and server-set ones are hidden, and connectors of
// features outside the plan are left out.
const FEATURE_OF_GROUP = { whatsapp: "whatsapp", metaAds: "metaAds", attendance: "attendance" };
function groupFor(groupOrId) {
  const group = typeof groupOrId === "string" ? R.getGroup(groupOrId) : groupOrId;
  if (!group || group.bootstrap) return null;
  const t = tenancy.currentTenant();
  if (!t) return null;
  const feat = FEATURE_OF_GROUP[group.id];
  if (feat && !t.features?.[feat]) return null;
  const fields = group.fields.filter((f) => !tenv.HIDDEN_KEYS.has(f.key) && !f.hidden);
  if (!fields.length) return null;
  return fields.length === group.fields.length ? group : { ...group, fields };
}

// Copies the values a pre-SaaS installation kept in .env into its own workspace database (once), so that workspace
// keeps working exactly as before now that .env is no longer read for workspace settings. Run inside that workspace.
async function adoptEnvValues(by = "migration") {
  const doc = await readDoc();
  const have = new Set(Object.keys(doc?.value?.items || {}));
  const values = {};
  for (const k of tenv.TENANT_KEYS) {
    if (tenv.SERVER_KEYS.has(k) || have.has(k)) continue;
    const v = process.env[k];
    if (v !== undefined && String(v).trim() !== "") values[k] = String(v).trim();
  }
  if (Object.keys(values).length) await saveValues(values, { by });
  return Object.keys(values);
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
const effective = (key) => tenv[key] || "";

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
  group = groupFor(group) || group;
  const { stored: st, failed, own } = stateNow();
  return {
    id: group.id, title: group.title, description: group.description, icon: group.icon, docsUrl: group.docsUrl || "",
    bootstrap: false, testable: !!group.test, webhook: !!group.webhook, leadApi: !!group.lead, maps: !!group.maps,
    status: statusOf(group),
    decryptError: group.fields.some((f) => failed.has(f.key)),
    fields: group.fields.map((f) => {
      const val = effective(f.key);
      // a value the workspace did not save itself comes from the platform (shared AI key, platform Meta app, defaults)
      const fromPlatform = !!val && !own[f.key];
      return {
        key: f.key, label: f.label, type: f.type, secret: !!f.secret, required: !!f.required, advanced: !!f.advanced,
        restart: false, generate: f.generate || "", help: f.help || "", placeholder: f.placeholder || "",
        isSet: !!val, source: st[f.key] ? "crm" : fromPlatform ? "platform" : "none",
        value: f.secret ? "" : val, masked: f.secret ? (fromPlatform ? "Provided by the platform" : mask(val)) : "",
        restartPending: false,
        updatedAt: st[f.key]?.at || null, updatedBy: st[f.key]?.by || null,
      };
    }),
  };
}

const catalog = () => R.GROUPS.map(groupFor).filter(Boolean).map(groupView);

// Webhook / lead API addresses shown to the workspace. The shared ones (platform domain, no workspace in the URL)
// route by phone number / page / API key; the /t/<workspace>/ ones work too.
const meta = () => {
  const t = current();
  const base = tenancy.platform().publicUrl;
  return {
    envFile: { enabled: false, path: "", exists: false },
    encryption: encryptionSource(),
    publicUrl: base,
    webhookUrl: `${base}/webhooks/meta`,
    leadApiUrl: `${base}/api/public/leads`,
    workspaceWebhookUrl: `${base}/t/${t.slug}/webhooks/meta`,
    restartPending: [],
    workspace: t.slug,
    whatsappMode: tenv.WA_CONNECT_MODE || "",
  };
};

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

// Writes values (any registry key, including server-set ones) into the current workspace. clear: keys to remove.
async function saveValues(set = {}, { by = "system", clear = [] } = {}) {
  const t = current();
  const S = Settings();
  try { await S.updateOne({ key: DOC_KEY }, { $setOnInsert: { value: { items: {} }, updatedBy: by } }, { upsert: true }); }
  catch (e) { if (e.code !== 11000) throw e; } // another request created it first
  const $set = {}, $unset = {};
  for (const [k, val] of Object.entries(set)) {
    const f = R.getField(k);
    if (!f || tenv.PLATFORM_KEYS.has(k)) continue;
    $set[`value.items.${k}`] = { v: f.secret ? encrypt(val) : val, enc: !!f.secret, at: new Date().toISOString(), by };
  }
  for (const k of clear) if (R.getField(k)) $unset[`value.items.${k}`] = "";
  const op = {};
  if (Object.keys($set).length) op.$set = { ...$set, updatedBy: by };
  if (Object.keys($unset).length) op.$unset = $unset;
  if (Object.keys(op).length) await S.updateOne({ key: DOC_KEY }, op);
  const values = await loadTenantConfig(t, { force: true });
  const st = tenancy.store();
  if (st) st.config = values; // the rest of this request already sees the new values
  await require("./routing").sync(t, values).catch((e) => console.error(`routing sync failed (${t.slug}):`, e.message));
  return values;
}

async function save(group, { set, del }, username) {
  const keys = [...Object.keys(set), ...del];
  const visible = groupFor(group);
  if (!visible || keys.some((k) => !visible.fields.some((f) => f.key === k))) {
    throw Object.assign(new Error("This setting is managed by the platform."), { status: 403 });
  }
  const t = current();
  await saveValues(set, { by: username, clear: del });
  console.log(`🔧 Connector "${group.id}" updated in workspace ${t.slug} by ${username}: ${keys.join(", ")}`);
  return { envFile: { written: false, unchanged: true }, restartRequired: false };
}

// Kept for older callers: workspaces no longer load anything at boot.
async function init() {}

module.exports = {
  init, catalog, groupView, groupFor, meta, plan, save, saveValues, adoptEnvValues, normalize, effective, encryptionSource,
  ENV_PATH, truthy, writeEnvFile, writeEnvEnabled, loadTenantConfig, encrypt, decrypt,
  _test: { applyEnvUpdates, formatEnvValue, encrypt, decrypt, mask },
};
