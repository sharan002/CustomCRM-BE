// Platform (SaaS control-plane) models — stored in the platform database, never in a workspace database.
const mongoose = require("mongoose");
const { Schema } = mongoose;

const tenantSchema = new Schema({
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  dbName: { type: String, required: true, unique: true },
  legacy: { type: Boolean, default: false },              // the pre-SaaS database (MONGO_URI)
  status: { type: String, enum: ["active", "suspended", "deleted"], default: "active", index: true },
  suspendedReason: { type: String, default: "" },
  plan: { type: String, default: "" },                    // Plan.key
  billing: {
    trialEndsAt: { type: Date, default: null },
    paidUntil: { type: Date, default: null },
    lifetime: { type: Boolean, default: false },          // never expires (legacy / comped)
  },
  limits: {                                               // per-workspace overrides (null = use the plan)
    maxUsers: { type: Number, default: null },
    maxLeads: { type: Number, default: null },
  },
  owner: { name: String, email: { type: String, lowercase: true, trim: true, index: true }, phone: String },
  emailVerified: { type: Boolean, default: false },
  notes: { type: String, default: "" },
  signup: { ip: String, userAgent: String, source: String },
  lastActiveAt: { type: Date, default: null },
  deletedAt: { type: Date, default: null },
  // Routing index for the shared endpoints on the platform domain (one webhook URL / lead API for every workspace).
  // Maintained automatically from the workspace's connectors; secrets are stored only as SHA-256 hashes.
  routing: {
    verifyTokenHash: { type: String, default: "" },
    phoneNumberIds: { type: [String], default: [] },
    wabaIds: { type: [String], default: [] },
    pageIds: { type: [String], default: [] },
    leadKeyHash: { type: String, default: "" },
    embedded: { type: Boolean, default: false },   // WhatsApp connected through the platform's Meta app
    hasAppSecret: { type: Boolean, default: false },
  },
}, { timestamps: true });
tenantSchema.index({ "routing.verifyTokenHash": 1 });
tenantSchema.index({ "routing.phoneNumberIds": 1 });
tenantSchema.index({ "routing.wabaIds": 1 });
tenantSchema.index({ "routing.pageIds": 1 });
tenantSchema.index({ "routing.leadKeyHash": 1 });

const planSchema = new Schema({
  key: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, default: "" },
  price: { type: Number, default: 0 },                    // per interval; 0 = free (never expires)
  currency: { type: String, default: "INR" },
  interval: { type: String, enum: ["month", "year"], default: "month" },
  maxUsers: { type: Number, default: 0 },                 // 0 = unlimited
  maxLeads: { type: Number, default: 0 },                 // 0 = unlimited
  features: {
    ai: { type: Boolean, default: false },                // platform AI key shared with the workspace
    whatsapp: { type: Boolean, default: true },
    metaAds: { type: Boolean, default: false },
    hr: { type: Boolean, default: false },
    attendance: { type: Boolean, default: false },
    studio: { type: Boolean, default: false },            // AI Studio: custom pages built by Claude (needs the Studio worker)
  },
  public: { type: Boolean, default: true },               // shown on the sign-up page
  active: { type: Boolean, default: true },               // can be chosen for new workspaces
  sort: { type: Number, default: 0 },
}, { timestamps: true });

const adminSchema = new Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  name: { type: String, default: "" },
  password: { type: String, required: true, select: false },  // bcrypt
  role: { type: String, enum: ["owner", "admin"], default: "admin" },
  active: { type: Boolean, default: true },
  lastLoginAt: { type: Date, default: null },
}, { timestamps: true });
adminSchema.set("toJSON", { transform: (_d, r) => { delete r.password; return r; } });

// email -> workspace directory, so people sign in with just their email.
const accountSchema = new Schema({
  email: { type: String, required: true, lowercase: true, trim: true },
  tenantId: { type: Schema.Types.ObjectId, required: true, index: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  username: { type: String, default: "" },
  role: { type: String, default: "" },
}, { timestamps: true });
accountSchema.index({ email: 1, tenantId: 1 }, { unique: true });

const configSchema = new Schema({
  key: { type: String, required: true, unique: true },
  value: { type: Schema.Types.Mixed, default: {} },
  updatedBy: { type: String, default: "" },
}, { timestamps: true, minimize: false });

const auditSchema = new Schema({
  actor: { type: String, default: "" },                   // platform admin email, or "signup" / "system"
  action: { type: String, required: true },
  tenantId: { type: Schema.Types.ObjectId, default: null, index: true },
  tenantSlug: { type: String, default: "" },
  details: { type: Schema.Types.Mixed, default: null },
  ip: { type: String, default: "" },
}, { timestamps: true });
auditSchema.index({ createdAt: -1 });

// AI Studio build requests (routes/studio.js ↔ the Studio worker in studio/). Kept in the platform database so one
// worker queue serves every workspace; each job belongs to exactly one workspace (tenantId) and the worker builds it in
// that workspace's own folder and sandbox.
const studioJobSchema = new Schema({
  tenantId: { type: Schema.Types.ObjectId, required: true, index: true },
  tenantSlug: { type: String, default: "" },
  requestedBy: { type: String, default: "" },              // username of the workspace admin
  request: { type: String, required: true },               // what the admin asked for
  baseJobId: { type: Schema.Types.ObjectId, default: null }, // build to start from (null = the starter template)
  status: { type: String, enum: ["queued", "running", "built", "failed", "cancelled"], default: "queued", index: true },
  log: { type: [{ _id: false, at: Date, text: String }], default: [] },
  summary: { type: String, default: "" },
  pages: { type: [{ _id: false, id: String, title: String, icon: String }], default: [] },
  files: { type: [String], default: [] },
  commit: { type: String, default: "" },                   // git commit of the workspace's Studio source for this build
  costUsd: { type: Number, default: 0 },
  turns: { type: Number, default: 0 },
  error: { type: String, default: "" },
  workerId: { type: String, default: "" },
  claimedAt: { type: Date, default: null },
  heartbeatAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
}, { timestamps: true });
studioJobSchema.index({ status: 1, createdAt: 1 });
studioJobSchema.index({ tenantId: 1, createdAt: -1 });

// One-time email links (verify email / reset password). Only a hash of the token is stored.
const emailTokenSchema = new Schema({
  type: { type: String, enum: ["verify", "reset"], required: true },
  tokenHash: { type: String, required: true, unique: true },
  email: { type: String, required: true, lowercase: true },
  tenantId: { type: Schema.Types.ObjectId, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  usedAt: { type: Date, default: null },
}, { timestamps: true });

const DEFAULT_PLATFORM_SETTINGS = {
  platformName: "CRM Cloud",
  supportEmail: "",
  logoUrl: "",
  primaryColor: "#2563eb",
  appUrl: "",                    // front-end address (CRM web app); also allowed by CORS. Used in emails.
  publicUrl: "",                 // public https address of the API, e.g. https://api.botkovai.in (webhooks, lead API, links)
  corsOrigins: [],               // extra front-end origins allowed to call the API
  timezone: "",                  // default timezone for workspaces (empty = TIMEZONE in .env, else Asia/Kolkata)
  defaultCountryCode: "",        // default dialing code for workspaces (empty = DEFAULT_COUNTRY_CODE in .env, else 91)
  // Shared OpenAI-compatible key for plans that include AI (empty = OPENAI_* in .env). apiKey is encrypted.
  ai: { apiKey: "", model: "", baseUrl: "" },
  // The platform's Meta app: one-click "Connect WhatsApp" (Embedded Signup) + the shared webhook. appSecret encrypted.
  // adsConfigId: optional "Facebook Login for Business" configuration for one-click Meta Ads / Lead Ads / Pixel.
  meta: { appId: "", appSecret: "", configId: "", adsConfigId: "", verifyToken: "", graphVersion: "v24.0" },
  // File storage for every workspace (HR documents). Each workspace gets its own folder. secretAccessKey encrypted.
  storage: { enabled: false, bucket: "", region: "", accessKeyId: "", secretAccessKey: "" },
  signupEnabled: true,
  requireEmailVerification: false,
  defaultPlan: "growth",
  trialDays: 14,
  aiSharing: true,               // workspaces on plans with "ai" use the platform OpenAI key (.env / main workspace)
  currency: "INR",
  smtp: { host: "", port: 587, secure: false, user: "", pass: "", from: "" },
};

const DEFAULT_PLANS = [
  { key: "free", name: "Free", description: "For trying things out", price: 0, maxUsers: 2, maxLeads: 500, sort: 1,
    features: { ai: false, whatsapp: true, metaAds: false, hr: false, attendance: false } },
  { key: "starter", name: "Starter", description: "Small sales teams", price: 999, maxUsers: 5, maxLeads: 5000, sort: 2,
    features: { ai: true, whatsapp: true, metaAds: false, hr: false, attendance: true } },
  { key: "growth", name: "Growth", description: "Everything, for growing teams", price: 2999, maxUsers: 20, maxLeads: 50000, sort: 3,
    features: { ai: true, whatsapp: true, metaAds: true, hr: true, attendance: true } },
];

const cache = {};
function model(name, schema, collection) {
  return () => {
    if (!cache[name]) {
      const conn = require("../services/tenancy").getPlatformConn();
      cache[name] = conn.models[name] || conn.model(name, schema, collection);
    }
    return cache[name];
  };
}

const Tenant = model("Tenant", tenantSchema, "tenants");
const Plan = model("Plan", planSchema, "plans");
const PlatformAdmin = model("PlatformAdmin", adminSchema, "admins");
const Account = model("Account", accountSchema, "accounts");
const PlatformConfig = model("PlatformConfig", configSchema, "config");
const Audit = model("Audit", auditSchema, "audit");
const EmailToken = model("EmailToken", emailTokenSchema, "emailtokens");
const StudioJob = model("StudioJob", studioJobSchema, "studiojobs");

async function ensureDefaults() {
  // build the unique indexes before anything is written (a brand-new platform database has none yet)
  await Promise.all([Tenant(), Plan(), PlatformAdmin(), Account(), PlatformConfig(), Audit(), EmailToken(), StudioJob()].map((m) => m.init().catch((e) => console.warn(`index build (${m.modelName}):`, e.message))));
  if (!(await Plan().estimatedDocumentCount())) {
    await Plan().insertMany(DEFAULT_PLANS.map((p) => ({ ...p, currency: DEFAULT_PLATFORM_SETTINGS.currency })));
    console.log("🏷  SaaS: default plans created (Free, Starter, Growth) — edit them in the admin panel");
  }
}

async function audit(actor, action, { tenant = null, details = null, ip = "" } = {}) {
  try {
    await Audit().create({ actor, action, tenantId: tenant?.id || tenant?._id || null, tenantSlug: tenant?.slug || "", details, ip });
  } catch (e) { console.error("audit log failed:", e.message); }
}

module.exports = { Tenant, Plan, PlatformAdmin, Account, PlatformConfig, Audit, EmailToken, StudioJob, ensureDefaults, audit, DEFAULT_PLATFORM_SETTINGS, DEFAULT_PLANS };
