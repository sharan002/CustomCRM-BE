// Multi-tenancy core (SaaS mode).
//
// Every workspace (tenant) gets its OWN MongoDB database on the same cluster. Requests, socket events and background
// jobs run inside a tenant context (AsyncLocalStorage); the CRM's models are thin proxies that resolve to the current
// tenant's database at call time, so the rest of the code keeps writing `Lead.find(...)` and can never see another
// workspace's data.
//
//   • The database from MONGO_URI is the "legacy" workspace (slug "main" by default): the CRM that existed before SaaS
//     mode keeps its data, logins, .env-based connectors and webhook URLs exactly as they were.
//   • Platform data (workspaces, plans, platform admins, email directory, audit log) lives in its own database
//     (PLATFORM_DB_NAME, default "<main db>_platform").
//   • Model access outside a tenant context throws — an isolation bug fails loudly instead of leaking data.
const { AsyncLocalStorage } = require("async_hooks");
const crypto = require("crypto");
const mongoose = require("mongoose");

const als = new AsyncLocalStorage();
const defs = new Map(); // model name -> { name, schema, collection, proxy }

let initialized = false;
let platformConn = null;
let legacy = null;           // the legacy tenant (plain object)
let readyResolve;
const readyPromise = new Promise((r) => { readyResolve = r; });

const LEGACY_SLUG = () => (process.env.LEGACY_WORKSPACE_SLUG || "main").toLowerCase();
const RESERVED_SLUGS = new Set(["admin", "api", "app", "www", "t", "platform", "setup", "login", "signup", "saas", "health", "static", "assets", "support", "help", "docs", "mail", "billing", "status", "root", "system", "default", "test"]);

// ── Context ─────────────────────────────────────────────────────────────────
const store = () => als.getStore() || null;
const currentTenant = () => store()?.tenant || null;

let configLoader = null; // set by services/connectors: (tenant) => Promise<config object>
const setConfigLoader = (fn) => { configLoader = fn; };

// Runs fn inside the tenant's context (its database, connectors and socket rooms).
async function runAs(tenant, fn) {
  if (!tenant) throw new Error("runAs: tenant is required");
  if (initialized) await platformSettings(); // keeps the platform values (shared AI key, storage, domain) fresh
  const config = configLoader ? await configLoader(tenant) : null;
  return als.run({ tenant, config }, fn);
}
// The pre-SaaS database (when it holds a CRM). Throws when there is none.
const runLegacy = (fn) => { if (!legacy) throw new Error("There is no main workspace on this server"); return runAs(legacy, fn); };

// ── Tenant-aware models ─────────────────────────────────────────────────────
function connFor(tenant) {
  if (tenant.legacy) return mongoose.connection;
  return mongoose.connection.useDb(tenant.dbName, { useCache: true });
}

function modelOn(conn, name) {
  if (conn.models[name]) return conn.models[name];
  // register every known schema on this connection so populate()/refs resolve inside the same database
  for (const d of defs.values()) if (!conn.models[d.name]) conn.model(d.name, d.schema, d.collection);
  return conn.models[name];
}

function resolveModel(def) {
  const t = currentTenant();
  if (!t) {
    const e = new Error(`No workspace context for model ${def.name} (tenant isolation guard)`);
    e.status = 500;
    throw e;
  }
  return modelOn(connFor(t), def.name);
}

// Drop-in replacement for mongoose.model(name, schema, collection) for workspace data.
function tenantModel(name, schema, collection) {
  if (defs.has(name)) return defs.get(name).proxy;
  // Registered on the default connection too: that IS the legacy workspace's database (same behaviour as before).
  const base = mongoose.models[name] || mongoose.model(name, schema, collection);
  const def = { name, schema, collection };
  def.proxy = new Proxy(base, {
    get(_t, prop) {
      const m = resolveModel(def);
      const v = Reflect.get(m, prop, m);
      return typeof v === "function" && prop !== "prototype" && prop !== "constructor" ? v.bind(m) : v;
    },
    set(_t, prop, value) { return Reflect.set(resolveModel(def), prop, value); },
    has(_t, prop) { return Reflect.has(resolveModel(def), prop); },
    construct(_t, args) { return Reflect.construct(resolveModel(def), args); },
    apply(_t, thisArg, args) { return Reflect.apply(resolveModel(def), thisArg, args); },
  });
  defs.set(name, def);
  return def.proxy;
}

// ── Platform database ───────────────────────────────────────────────────────
function platformDbName() {
  return (process.env.PLATFORM_DB_NAME || `${mongoose.connection.name || "crm"}_platform`).slice(0, 60);
}
function getPlatformConn() {
  if (!platformConn) {
    if (mongoose.connection.readyState !== 1) throw new Error("Database is not connected yet");
    platformConn = mongoose.connection.useDb(platformDbName(), { useCache: true });
  }
  return platformConn;
}
const P = () => require("../models/platform");

// ── Tenant registry (cached) ────────────────────────────────────────────────
const TTL = 30 * 1000;
const byId = new Map();     // id -> { tenant, at }
const bySlug = new Map();   // slug -> id
const byDb = new Map();     // dbName -> id

let plansCache = { at: 0, list: [] };
async function plans({ fresh = false } = {}) {
  if (!fresh && plansCache.list.length && Date.now() - plansCache.at < TTL) return plansCache.list;
  let list = await P().Plan().find({}).sort({ sort: 1, price: 1 }).lean();
  if (!list.length) {
    await P().ensureDefaults();
    list = await P().Plan().find({}).sort({ sort: 1, price: 1 }).lean();
  }
  plansCache = { at: Date.now(), list };
  return plansCache.list;
}

let psCache = { at: 0, value: null };
let resolved = null; // platform values with secrets decrypted and .env fallbacks applied (server-side only)
async function platformSettings({ fresh = false } = {}) {
  if (!fresh && psCache.value && Date.now() - psCache.at < TTL) return psCache.value;
  const { DEFAULT_PLATFORM_SETTINGS: D } = P();
  const v = (await P().PlatformConfig().findOne({ key: "settings" }).lean())?.value || {};
  const value = { ...D, ...v };
  for (const k of ["smtp", "ai", "meta", "storage"]) value[k] = { ...D[k], ...(v[k] || {}) };
  psCache = { at: Date.now(), value };
  resolved = resolve(value);
  return value;
}
const platformSettingsSync = () => psCache.value || P().DEFAULT_PLATFORM_SETTINGS;

function resolve(ps) {
  const { tryDecrypt } = require("./secretBox");
  const e = process.env;
  const list = (x) => String(x || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  const aiKey = tryDecrypt(ps.ai.apiKey);
  const st = ps.storage;
  const stSecret = tryDecrypt(st.secretAccessKey);
  return {
    publicUrl: String(ps.publicUrl || e.PUBLIC_URL || "").replace(/\/+$/, ""),
    // the CRM web app, e.g. https://crm.botkovai.in (admin panel → Platform settings, else APP_URL); always allowed by CORS
    appUrl: String(ps.appUrl || e.APP_URL || "").replace(/\/+$/, ""),
    corsOrigins: (() => {
      const app = String(ps.appUrl || e.APP_URL || "").replace(/\/+$/, "");
      return [...new Set([...list(e.CORS_ORIGINS || (app ? "" : "http://localhost:5173")), ...(app ? [app] : []), ...(ps.corsOrigins || []).map((o) => String(o).replace(/\/+$/, ""))])];
    })(),
    timezone: ps.timezone || e.TIMEZONE || "Asia/Kolkata",
    defaultCountryCode: String(ps.defaultCountryCode || e.DEFAULT_COUNTRY_CODE || "91").replace(/\D/g, ""),
    // the AI key is taken as a set: either everything from the admin panel, or everything from .env
    ai: aiKey ? { apiKey: aiKey, model: ps.ai.model || "", baseUrl: ps.ai.baseUrl || "" } : { apiKey: e.OPENAI_API_KEY || "", model: e.OPENAI_CHAT_MODEL || "", baseUrl: e.OPENAI_BASE_URL || "" },
    meta: {
      appId: (ps.meta.appId || e.META_APP_ID || "").trim(),
      appSecret: tryDecrypt(ps.meta.appSecret) || e.META_APP_SECRET || "",
      configId: (ps.meta.configId || e.META_CONFIG_ID || e.WHATSAPP_CONFIG_ID || "").trim(),
      adsConfigId: (ps.meta.adsConfigId || e.META_ADS_CONFIG_ID || "").trim(),
      verifyToken: ps.meta.verifyToken || e.META_VERIFY_TOKEN || e.WA_VERIFY_TOKEN || "",
      graphVersion: ps.meta.graphVersion || e.META_GRAPH_VERSION || "v24.0",
    },
    storage: st.bucket && st.accessKeyId && stSecret
      ? { enabled: st.enabled !== false, bucket: st.enabled !== false ? st.bucket : "", region: st.region || "us-east-1", accessKeyId: st.accessKeyId, secretAccessKey: stSecret }
      : { enabled: /^(1|true|yes|on)$/i.test(e.USE_S3 || "") && !!e.S3_BUCKET, bucket: e.S3_BUCKET || "", region: e.S3_REGION || "us-east-1", accessKeyId: e.AWS_ACCESS_KEY_ID || "", secretAccessKey: e.AWS_SECRET_ACCESS_KEY || "" },
  };
}
// Synchronous access for code paths that cannot await (config getters). Before the database is ready: .env only.
const platform = () => resolved || resolve(P().DEFAULT_PLATFORM_SETTINGS);

const ALL_FEATURES = ["ai", "whatsapp", "metaAds", "hr", "attendance"];

// Access state: active | trial | expired (legacy and free plans never expire).
function accessOf(doc, plan) {
  if (doc.legacy) return { status: "active", trialEndsAt: null, paidUntil: null, daysLeft: null };
  const now = Date.now();
  const paidUntil = doc.billing?.paidUntil ? new Date(doc.billing.paidUntil) : null;
  const trialEndsAt = doc.billing?.trialEndsAt ? new Date(doc.billing.trialEndsAt) : null;
  const free = plan && Number(plan.price || 0) === 0;
  if (free || doc.billing?.lifetime) return { status: "active", trialEndsAt, paidUntil, daysLeft: null };
  if (paidUntil && +paidUntil > now) return { status: "active", trialEndsAt, paidUntil, daysLeft: Math.ceil((+paidUntil - now) / 86400000) };
  if (trialEndsAt && +trialEndsAt > now) return { status: "trial", trialEndsAt, paidUntil, daysLeft: Math.ceil((+trialEndsAt - now) / 86400000) };
  return { status: "expired", trialEndsAt, paidUntil, daysLeft: 0 };
}

function shape(doc, planList) {
  const plan = planList.find((p) => p.key === doc.plan) || null;
  const features = {};
  for (const f of ALL_FEATURES) features[f] = doc.legacy ? true : !!(plan?.features?.[f]);
  const lim = (k) => {
    if (doc.legacy) return 0;
    const o = doc.limits?.[k];
    return o !== undefined && o !== null && o !== "" ? Number(o) || 0 : Number(plan?.[k] || 0);
  };
  return {
    id: String(doc._id), slug: doc.slug, name: doc.name, dbName: doc.dbName, legacy: !!doc.legacy,
    emailVerified: !!doc.legacy || !!doc.emailVerified, ownerEmail: doc.owner?.email || "",
    status: doc.status, plan: plan ? { key: plan.key, name: plan.name, price: plan.price, currency: plan.currency } : null,
    features, limits: { maxUsers: lim("maxUsers"), maxLeads: lim("maxLeads") },
    access: accessOf(doc, plan),
  };
}

function remember(t) {
  byId.set(t.id, { tenant: t, at: Date.now() });
  bySlug.set(t.slug, t.id);
  byDb.set(t.dbName, t.id);
  if (t.legacy) legacy = t;
  return t;
}
function forget(id) {
  const c = byId.get(String(id));
  if (c) { bySlug.delete(c.tenant.slug); byDb.delete(c.tenant.dbName); }
  byId.delete(String(id));
}

async function loadTenant(query) {
  const doc = await P().Tenant().findOne(query).lean();
  if (!doc || doc.status === "deleted") return null;
  return remember(shape(doc, await plans()));
}

// getTenant({ id }) | getTenant({ slug }) — cached for 30 s; null when missing or deleted.
async function getTenant({ id, slug } = {}) {
  if (slug && !id) id = bySlug.get(String(slug).toLowerCase());
  if (id) {
    const c = byId.get(String(id));
    if (c && Date.now() - c.at < TTL) return c.tenant;
    if (!mongoose.isValidObjectId(id)) return null;
    return loadTenant({ _id: id });
  }
  if (slug) return loadTenant({ slug: String(slug).toLowerCase() });
  return null;
}
const tenantIdForDb = (dbName) => byDb.get(dbName) || null;
const legacyTenant = () => legacy;

// ── Initialisation (after the database connection exists) ───────────────────
async function init() {
  if (initialized) return;
  const p = P();
  await p.ensureDefaults();
  let doc = await p.Tenant().findOne({ legacy: true }).lean();
  // A database that already holds a CRM (from before SaaS mode) becomes a workspace; a fresh install has none.
  if (!doc && (await hasCrmData())) {
    // The pre-SaaS database becomes the first workspace. Its name comes from its own branding.
    let name = "Main workspace";
    try {
      const s = await mongoose.connection.collection("settings").findOne({ key: "workspace" });
      if (s?.value?.brand?.name) name = s.value.brand.name;
    } catch { /* fresh database */ }
    doc = (await p.Tenant().create({
      slug: LEGACY_SLUG(), name, dbName: mongoose.connection.name, legacy: true, status: "active", plan: "",
      billing: { lifetime: true },
    })).toObject();
    console.log(`🏢 SaaS: existing database "${doc.dbName}" registered as workspace "${doc.slug}"`);
  }
  if (doc) remember(shape(doc, await plans({ fresh: true })));
  if (!(await p.PlatformConfig().exists({ key: "settings" }))) {
    const { randomToken } = require("./secretBox");
    await p.PlatformConfig().create({ key: "settings", value: {
      ...p.DEFAULT_PLATFORM_SETTINGS,
      platformName: doc?.name && doc.name !== "Main workspace" ? doc.name : p.DEFAULT_PLATFORM_SETTINGS.platformName,
      meta: { ...p.DEFAULT_PLATFORM_SETTINGS.meta, verifyToken: randomToken(18) },
    }, updatedBy: "system" });
  }
  await platformSettings({ fresh: true });
  initialized = true;
  readyResolve();
}
async function hasCrmData() {
  const db = mongoose.connection.db;
  const [users, ws] = await Promise.all([
    db.collection("users").estimatedDocumentCount().catch(() => 0),
    db.collection("settings").findOne({ key: "workspace" }).catch(() => null),
  ]);
  return users > 0 || !!ws;
}
const isReady = () => initialized;
const whenReady = () => readyPromise;

// Runs fn once per usable workspace (active, not expired) — for cron jobs. Errors are isolated per workspace.
async function forEachTenant(fn, { feature = null, label = "job" } = {}) {
  await readyPromise;
  const docs = await P().Tenant().find({ status: "active" }).lean();
  const planList = await plans();
  for (const d of docs) {
    const t = remember(shape(d, planList));
    if (t.access.status === "expired") continue;
    if (feature && !t.features[feature]) continue;
    try { await runAs(t, fn); }
    catch (e) { console.error(`❌ ${label} failed for workspace ${t.slug}:`, e.message); }
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────
const slugify = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
const validSlug = (s) => /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/.test(s || "") && !RESERVED_SLUGS.has(s);
function newDbName() {
  const base = (process.env.TENANT_DB_PREFIX || mongoose.connection.name || "crm").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 30);
  return `${base}_t_${crypto.randomBytes(5).toString("hex")}`;
}

// Public description of the current workspace for the front-end.
function publicWorkspace() {
  const t = currentTenant();
  if (!t) return null;
  return { id: t.id, slug: t.slug, name: t.name, legacy: t.legacy, plan: t.plan, features: t.features, limits: t.limits, access: t.access };
}

// Wraps multer (or any stream-consuming middleware) so the tenant context survives its callbacks.
function keepContext(mw) {
  return (req, res, next) => {
    const st = als.getStore();
    mw(req, res, (err) => (st ? als.run(st, () => next(err)) : next(err)));
  };
}
function wrapUpload(m) {
  return new Proxy(m, {
    get(target, prop) {
      const v = target[prop];
      if (["single", "array", "fields", "any", "none"].includes(prop)) return (...a) => keepContext(v.apply(target, a));
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

module.exports = {
  als, store, currentTenant, runAs, runLegacy, setConfigLoader,
  tenantModel, connFor, modelOn, getPlatformConn, platformDbName,
  init, isReady, whenReady, getTenant, forget, legacyTenant, tenantIdForDb, forEachTenant,
  plans, platformSettings, platformSettingsSync, platform, accessOf, ALL_FEATURES,
  slugify, validSlug, newDbName, RESERVED_SLUGS, publicWorkspace, keepContext, wrapUpload,
  invalidatePlans: () => { plansCache = { at: 0, list: [] }; byId.clear(); },
  invalidateSettings: () => { psCache = { at: 0, value: null }; },
};
