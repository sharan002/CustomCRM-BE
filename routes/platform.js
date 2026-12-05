// SaaS admin panel API (platform owner / staff). Separate accounts and tokens (scope "platform") from CRM users.
//
//   GET  /platform/status                    has an owner been created? is the setup code needed?
//   POST /platform/claim                     create the first owner (setup code from the server console)
//   POST /platform/login | GET /platform/me | POST /platform/change-password
//   GET  /platform/stats                     dashboard numbers
//   GET  /platform/tenants  POST /platform/tenants
//   GET|PATCH|DELETE /platform/tenants/:id   POST /platform/tenants/:id/impersonate
//   GET|POST /platform/plans  PUT|DELETE /platform/plans/:key
//   GET|PUT /platform/settings  POST /platform/settings/test-email
//   GET|POST /platform/admins  PATCH|DELETE /platform/admins/:id   (owner only)
//   GET  /platform/audit
const router = require("express").Router();
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const env = require("../config/env");
const tenancy = require("../services/tenancy");
const provision = require("../services/provision");
const passwords = require("../services/passwords");
const directory = require("../services/directory");
const mailer = require("../services/mailer");
const setup = require("../services/setup");
const { rateLimit } = require("../middleware/auth");
const { SEAT_ROLES } = require("../services/plans");

const P = () => require("../models/platform");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ success: false, message: e.message });
  console.error(`platform ${req.method} ${req.path} failed:`, e);
  res.status(500).json({ success: false, message: env.isProd ? "Server error" : e.message });
});
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

router.use((req, res, next) => (tenancy.isReady() ? next() : res.status(503).json({ success: false, message: "The platform is still starting up." })));

// ── Auth ────────────────────────────────────────────────────────────────────
const signPlatform = (a) => jwt.sign({ scope: "platform", pid: String(a._id), role: a.role }, env.jwtSecret, { expiresIn: "8h" });

async function platformAuth(req, res, next) {
  try {
    const h = req.headers.authorization || "";
    const p = jwt.verify(h.startsWith("Bearer ") ? h.slice(7) : "", env.jwtSecret);
    if (p.scope !== "platform") throw new Error("wrong scope");
    const a = await P().PlatformAdmin().findById(p.pid).lean();
    if (!a || !a.active) throw new Error("inactive");
    req.admin = { id: String(a._id), email: a.email, name: a.name, role: a.role };
    next();
  } catch { res.status(401).json({ success: false, message: "Please sign in to the admin panel." }); }
}
const ownerOnly = (req, res, next) => (req.admin?.role === "owner" ? next() : res.status(403).json({ success: false, message: "Only the platform owner can do this." }));
const log = (req, action, opts = {}) => P().audit(req.admin?.email || "system", action, { ...opts, ip: req.ip });

router.get("/platform/status", wrap(async (req, res) => {
  const hasOwner = !!(await P().PlatformAdmin().exists({}));
  res.json({ success: true, hasOwner, codeRequired: !hasOwner && setup.codeRequired(req) });
}));

router.post("/platform/claim", rateLimit({ max: 10, key: (r) => `pclaim:${r.ip}` }), wrap(async (req, res) => {
  if (await P().PlatformAdmin().exists({})) throw bad("The admin panel already has an owner — sign in instead.", 409);
  if (!setup.codeOk(req)) throw bad("Wrong setup code. It is printed in the server console when the backend starts.", 403);
  const email = String(req.body?.email || "").trim().toLowerCase();
  const name = String(req.body?.name || "").trim().slice(0, 60);
  const password = String(req.body?.password || "");
  if (!EMAIL.test(email)) throw bad("Enter a valid email address.");
  const weak = passwords.strengthError(password, { email });
  if (weak) throw bad(weak);
  const a = await P().PlatformAdmin().create({ email, name, password: await passwords.hash(password), role: "owner", lastLoginAt: new Date() });
  await P().audit(email, "admin.claim_owner", { ip: req.ip });
  res.json({ success: true, token: signPlatform(a), admin: a.toJSON() });
}));

router.post("/platform/login", rateLimit({ max: 20, key: (r) => `plogin:${r.ip}` }), wrap(async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const a = await P().PlatformAdmin().findOne({ email }).select("+password");
  if (!a || !a.active || !(await passwords.verify(a.password, String(req.body?.password || "")))) {
    return res.json({ success: false, message: "Invalid email or password" });
  }
  a.lastLoginAt = new Date();
  await a.save();
  await P().audit(email, "admin.login", { ip: req.ip });
  res.json({ success: true, token: signPlatform(a), admin: a.toJSON() });
}));

router.use("/platform", (req, res, next) => (["/status", "/claim", "/login"].includes(req.path) ? next() : platformAuth(req, res, next)));

router.get("/platform/me", wrap(async (req, res) => res.json({ success: true, admin: req.admin })));

router.post("/platform/change-password", wrap(async (req, res) => {
  const a = await P().PlatformAdmin().findById(req.admin.id).select("+password");
  if (!(await passwords.verify(a.password, String(req.body?.currentPassword || "")))) throw bad("Current password is wrong.");
  const weak = passwords.strengthError(req.body?.newPassword, { email: a.email });
  if (weak) throw bad(weak);
  a.password = await passwords.hash(String(req.body.newPassword));
  await a.save();
  await log(req, "admin.change_password");
  res.json({ success: true });
}));

// ── Workspaces ──────────────────────────────────────────────────────────────
async function usageOf(t) {
  try {
    return await tenancy.runAs(t, async () => {
      const { User, Lead } = require("../models");
      const [users, employees, leads] = await Promise.all([
        User.countDocuments({ role: { $in: SEAT_ROLES }, active: { $ne: false } }),
        User.countDocuments({ role: "employee" }),
        Lead.estimatedDocumentCount(),
      ]);
      return { users, employees, leads };
    });
  } catch (e) { return { users: null, employees: null, leads: null, error: e.message }; }
}

function view(doc, shaped) {
  const s = shaped || {};
  return {
    id: String(doc._id), slug: doc.slug, name: doc.name, legacy: !!doc.legacy, status: doc.status, suspendedReason: doc.suspendedReason || "",
    plan: doc.plan, planName: s.plan?.name || (doc.legacy ? "Main workspace" : doc.plan || "—"),
    billing: doc.billing || {}, access: s.access || null, limits: s.limits || null, limitOverrides: doc.limits || {},
    features: s.features || null, owner: doc.owner || {}, emailVerified: !!doc.emailVerified, notes: doc.notes || "",
    signup: doc.signup || {}, createdAt: doc.createdAt, lastActiveAt: doc.lastActiveAt, deletedAt: doc.deletedAt,
    dbName: doc.dbName,
    whatsapp: { mode: doc.routing?.embedded ? "one-click" : doc.routing?.phoneNumberIds?.length ? "own app" : "", phoneNumberIds: doc.routing?.phoneNumberIds || [], pageIds: doc.routing?.pageIds || [] },
  };
}

async function findTenantDoc(id) {
  if (!mongoose.isValidObjectId(id)) throw bad("Workspace not found", 404);
  const doc = await P().Tenant().findById(id).lean();
  if (!doc) throw bad("Workspace not found", 404);
  return doc;
}

router.get("/platform/tenants", wrap(async (req, res) => {
  const q = String(req.query.q || "").trim();
  const status = String(req.query.status || "");
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(5, Number(req.query.limit) || 25));
  const filter = {};
  if (["active", "suspended", "deleted"].includes(status)) filter.status = status;
  else filter.status = { $ne: "deleted" };
  if (req.query.plan) filter.plan = String(req.query.plan);
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ name: rx }, { slug: rx }, { "owner.email": rx }, { "owner.name": rx }];
  }
  const [total, docs, planList] = await Promise.all([
    P().Tenant().countDocuments(filter),
    P().Tenant().find(filter).sort({ legacy: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    tenancy.plans(),
  ]);
  const tenants = await Promise.all(docs.map(async (d) => {
    const shaped = d.status === "deleted" ? null : await tenancy.getTenant({ id: String(d._id) });
    const v = view(d, shaped || { access: tenancy.accessOf(d, planList.find((p) => p.key === d.plan)) });
    if (shaped && req.query.usage !== "0") v.usage = await usageOf(shaped);
    return v;
  }));
  // derived access filter (trial / expired / paying) is applied after shaping
  const access = String(req.query.access || "");
  res.json({ success: true, total, page, pages: Math.max(1, Math.ceil(total / limit)), tenants: access ? tenants.filter((t) => t.access?.status === access) : tenants });
}));

router.post("/platform/tenants", wrap(async (req, res) => {
  const b = req.body || {};
  const { tenant, user } = await provision.createWorkspace(b, {
    planKey: b.plan, trialDays: b.trialDays === undefined || b.trialDays === "" ? undefined : Number(b.trialDays),
    source: "admin", ip: req.ip, actor: req.admin.email, emailVerified: true,
  });
  if (b.sendWelcome) provision.sendVerification(req, { email: user.useremail, tenant, userId: user._id, name: b.name }).catch(() => {});
  res.status(201).json({ success: true, tenant: view(await findTenantDoc(tenant.id), tenant) });
}));

router.get("/platform/tenants/:id", wrap(async (req, res) => {
  const doc = await findTenantDoc(req.params.id);
  const shaped = doc.status === "deleted" ? null : await tenancy.getTenant({ id: String(doc._id) });
  const out = view(doc, shaped);
  if (shaped) {
    Object.assign(out, await tenancy.runAs(shaped, async () => {
      const { User, Settings } = require("../models");
      const C = require("../services/connectors");
      const [users, ws, conn] = await Promise.all([
        User.find({}).select("username useremail role active lastLoginAt createdAt").sort({ role: 1, username: 1 }).limit(500).lean(),
        Settings.findOne({ key: "workspace" }).lean(),
        Settings.findOne({ key: "connectors" }).lean(),
      ]);
      // connector status only (never values); legacy reflects .env too
      const connectors = C.catalog().map((g) => ({ id: g.id, title: g.title, status: g.status }));
      return { users, brand: ws?.value?.brand || null, connectors, connectorsSaved: Object.keys(conn?.value?.items || {}).length };
    }));
    out.usage = await usageOf(shaped);
  }
  out.audit = await P().Audit().find({ tenantId: doc._id }).sort({ createdAt: -1 }).limit(30).lean();
  res.json({ success: true, tenant: out });
}));

const dateOrNull = (v) => {
  if (v === null || v === "") return null;
  const d = new Date(v);
  if (Number.isNaN(+d)) throw bad("Invalid date");
  return d;
};
const numOrNull = (v) => (v === null || v === "" || v === undefined ? null : Math.max(0, Math.floor(Number(v))) || 0);

router.patch("/platform/tenants/:id", wrap(async (req, res) => {
  const doc = await findTenantDoc(req.params.id);
  if (doc.status === "deleted") throw bad("This workspace was deleted.");
  const b = req.body || {};
  const $set = {};
  if (typeof b.name === "string" && b.name.trim()) $set.name = b.name.trim().slice(0, 80);
  if (typeof b.notes === "string") $set.notes = b.notes.slice(0, 4000);
  if (!doc.legacy) {
    if (b.status !== undefined) {
      if (!["active", "suspended"].includes(b.status)) throw bad("Status must be active or suspended");
      $set.status = b.status;
      $set.suspendedReason = b.status === "suspended" ? String(b.suspendedReason || "").slice(0, 300) : "";
    }
    if (b.plan !== undefined) {
      if (!(await P().Plan().exists({ key: b.plan }))) throw bad("Unknown plan");
      $set.plan = b.plan;
    }
    if (b.trialEndsAt !== undefined) $set["billing.trialEndsAt"] = dateOrNull(b.trialEndsAt);
    if (b.extendTrialDays) {
      const base = Math.max(Date.now(), +new Date(doc.billing?.trialEndsAt || 0));
      $set["billing.trialEndsAt"] = new Date(base + Number(b.extendTrialDays) * 86400000);
    }
    if (b.paidUntil !== undefined) $set["billing.paidUntil"] = dateOrNull(b.paidUntil);
    if (b.lifetime !== undefined) $set["billing.lifetime"] = !!b.lifetime;
    if (b.maxUsers !== undefined) $set["limits.maxUsers"] = numOrNull(b.maxUsers);
    if (b.maxLeads !== undefined) $set["limits.maxLeads"] = numOrNull(b.maxLeads);
    if (b.emailVerified !== undefined) $set.emailVerified = !!b.emailVerified;
  } else if (b.status === "suspended") throw bad("The main workspace cannot be suspended.");
  if (!Object.keys($set).length) throw bad("Nothing to change.");
  await P().Tenant().updateOne({ _id: doc._id }, { $set });
  tenancy.forget(doc._id);
  // keep the workspace's own brand name in step with a rename
  if ($set.name) {
    const t = await tenancy.getTenant({ id: String(doc._id) });
    if (t) await tenancy.runAs(t, () => require("../services/settings").saveSettings({ brand: { name: $set.name } }, req.admin.email)).catch(() => {});
  }
  await log(req, $set.status === "suspended" ? "workspace.suspend" : $set.status === "active" && doc.status === "suspended" ? "workspace.reactivate" : "workspace.update",
    { tenant: doc, details: Object.fromEntries(Object.entries($set).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])) });
  const fresh = await findTenantDoc(doc._id);
  res.json({ success: true, tenant: view(fresh, await tenancy.getTenant({ id: String(doc._id) })) });
}));

router.post("/platform/tenants/:id/impersonate", wrap(async (req, res) => {
  const doc = await findTenantDoc(req.params.id);
  const t = await tenancy.getTenant({ id: String(doc._id) });
  if (!t) throw bad("This workspace was deleted.");
  const out = await tenancy.runAs(t, async () => {
    const { User } = require("../models");
    const admin = await User.findOne({ role: "admin", active: { $ne: false } }).sort({ createdAt: 1 });
    if (!admin) throw bad("This workspace has no active admin to sign in as.");
    const { signToken } = require("../middleware/auth");
    return { accessToken: signToken(admin, { imp: req.admin.email }, { expiresIn: "1h" }), username: admin.username };
  });
  await log(req, "workspace.impersonate", { tenant: doc, details: { as: out.username } });
  res.json({ success: true, ...out, workspace: { slug: t.slug, name: t.name } });
}));

router.post("/platform/tenants/:id/resync", wrap(async (req, res) => {
  const doc = await findTenantDoc(req.params.id);
  const t = await tenancy.getTenant({ id: String(doc._id) });
  if (!t) throw bad("This workspace was deleted.");
  const n = await tenancy.runAs(t, () => directory.syncTenant());
  res.json({ success: true, accounts: n });
}));

router.delete("/platform/tenants/:id", ownerOnly, wrap(async (req, res) => {
  const doc = await findTenantDoc(req.params.id);
  if (doc.legacy) throw bad("The main workspace cannot be deleted.");
  const drop = !!req.body?.dropDatabase;
  if (drop && req.body?.confirm !== doc.slug) throw bad(`Type the workspace address "${doc.slug}" to confirm permanent deletion.`);
  await P().Account().deleteMany({ tenantId: doc._id });
  if (drop) {
    await provision.dropWorkspace(doc);
    await P().Tenant().deleteOne({ _id: doc._id });
  } else {
    await P().Tenant().updateOne({ _id: doc._id }, { $set: { status: "deleted", deletedAt: new Date() } });
  }
  tenancy.forget(doc._id);
  await log(req, drop ? "workspace.destroy" : "workspace.delete", { tenant: doc });
  res.json({ success: true });
}));

router.post("/platform/tenants/:id/restore", ownerOnly, wrap(async (req, res) => {
  const doc = await findTenantDoc(req.params.id);
  if (doc.status !== "deleted") throw bad("This workspace is not deleted.");
  await P().Tenant().updateOne({ _id: doc._id }, { $set: { status: "active", deletedAt: null } });
  tenancy.forget(doc._id);
  const t = await tenancy.getTenant({ id: String(doc._id) });
  if (t) await tenancy.runAs(t, () => directory.syncTenant()).catch(() => {});
  await log(req, "workspace.restore", { tenant: doc });
  res.json({ success: true });
}));

// ── Dashboard ───────────────────────────────────────────────────────────────
let statsCache = { at: 0, data: null };
router.get("/platform/stats", wrap(async (req, res) => {
  if (statsCache.data && Date.now() - statsCache.at < 60 * 1000 && req.query.fresh !== "1") return res.json({ success: true, ...statsCache.data });
  const Tenant = P().Tenant();
  const planList = await tenancy.plans();
  const docs = await Tenant.find({ status: { $ne: "deleted" } }).lean();
  // last 30 calendar days in the platform timezone (TIMEZONE), today included
  const { dateString, addDays } = require("../services/time");
  const today = dateString();
  const byDay = {};
  for (let i = 29; i >= 0; i--) byDay[addDays(today, -i)] = 0;
  const counts = { total: docs.length, active: 0, suspended: 0, trial: 0, paying: 0, expired: 0, free: 0 };
  const byPlan = {};
  const mrr = {};
  let active7 = 0, users = 0, leads = 0;
  for (const d of docs) {
    if (d.status === "suspended") counts.suspended++; else counts.active++;
    const plan = planList.find((p) => p.key === d.plan);
    const acc = tenancy.accessOf(d, plan);
    if (!d.legacy) {
      if (acc.status === "trial") counts.trial++;
      else if (acc.status === "expired") counts.expired++;
      else if (plan && Number(plan.price) > 0 && !d.billing?.lifetime) {
        counts.paying++;
        const monthly = plan.interval === "year" ? plan.price / 12 : plan.price;
        mrr[plan.currency || "INR"] = (mrr[plan.currency || "INR"] || 0) + monthly;
      } else counts.free++;
      byPlan[d.plan || "—"] = (byPlan[d.plan || "—"] || 0) + 1;
    }
    const day = d.createdAt && dateString(d.createdAt);
    if (day in byDay && !d.legacy) byDay[day]++;
    if (d.lastActiveAt && Date.now() - +new Date(d.lastActiveAt) < 7 * 86400000) active7++;
    if (d.status === "active") {
      const t = await tenancy.getTenant({ id: String(d._id) });
      if (t) { const u = await usageOf(t); users += u.users || 0; leads += u.leads || 0; }
    }
  }
  const recent = (await Tenant.find({ legacy: { $ne: true }, status: { $ne: "deleted" } }).sort({ createdAt: -1 }).limit(8).lean())
    .map((d) => ({ id: String(d._id), slug: d.slug, name: d.name, plan: d.plan, owner: d.owner?.email, createdAt: d.createdAt, access: tenancy.accessOf(d, planList.find((p) => p.key === d.plan)).status }));
  const data = {
    counts, active7, users, leads, mrr, recent,
    signups: Object.entries(byDay).map(([date, n]) => ({ date, n })),
    byPlan: Object.entries(byPlan).map(([key, n]) => ({ key, name: planList.find((p) => p.key === key)?.name || key, n })),
  };
  statsCache = { at: Date.now(), data };
  res.json({ success: true, ...data });
}));

// ── Plans ───────────────────────────────────────────────────────────────────
function cleanPlan(b = {}, { partial = false } = {}) {
  const out = {};
  if (!partial || b.key !== undefined) {
    const key = tenancy.slugify(b.key || b.name);
    if (!key) throw bad("Plan key is required");
    out.key = key;
  }
  if (!partial || b.name !== undefined) {
    if (!String(b.name || "").trim()) throw bad("Plan name is required");
    out.name = String(b.name).trim().slice(0, 40);
  }
  if (b.description !== undefined) out.description = String(b.description || "").slice(0, 200);
  if (b.price !== undefined) { const n = Number(b.price); if (!(n >= 0)) throw bad("Price must be 0 or more"); out.price = Math.round(n * 100) / 100; }
  if (b.currency !== undefined) out.currency = String(b.currency || "INR").toUpperCase().slice(0, 3);
  if (b.interval !== undefined) out.interval = b.interval === "year" ? "year" : "month";
  for (const k of ["maxUsers", "maxLeads", "sort"]) if (b[k] !== undefined) out[k] = Math.max(0, Math.floor(Number(b[k]) || 0));
  for (const k of ["public", "active"]) if (b[k] !== undefined) out[k] = !!b[k];
  if (b.features && typeof b.features === "object") {
    out.features = {};
    for (const f of tenancy.ALL_FEATURES) out.features[f] = !!b.features[f];
  }
  return out;
}

router.get("/platform/plans", wrap(async (req, res) => {
  const list = await tenancy.plans({ fresh: true });
  const usage = await P().Tenant().aggregate([{ $match: { status: { $ne: "deleted" }, legacy: { $ne: true } } }, { $group: { _id: "$plan", n: { $sum: 1 } } }]);
  res.json({ success: true, plans: list.map((p) => ({ ...p, workspaces: usage.find((u) => u._id === p.key)?.n || 0 })) });
}));
router.post("/platform/plans", wrap(async (req, res) => {
  const p = cleanPlan(req.body);
  if (await P().Plan().exists({ key: p.key })) throw bad("A plan with that key already exists", 409);
  if (p.sort === undefined) p.sort = ((await P().Plan().findOne({}).sort({ sort: -1 }).lean())?.sort || 0) + 1; // new plans go last
  const doc = await P().Plan().create(p);
  tenancy.invalidatePlans();
  await log(req, "plan.create", { details: p });
  res.status(201).json({ success: true, plan: doc });
}));
router.put("/platform/plans/:key", wrap(async (req, res) => {
  const p = cleanPlan(req.body, { partial: true });
  delete p.key; // keys are permanent (workspaces refer to them)
  const doc = await P().Plan().findOneAndUpdate({ key: req.params.key }, { $set: p }, { new: true });
  if (!doc) throw bad("Plan not found", 404);
  tenancy.invalidatePlans();
  await log(req, "plan.update", { details: { key: req.params.key, ...p } });
  res.json({ success: true, plan: doc });
}));
router.delete("/platform/plans/:key", wrap(async (req, res) => {
  const inUse = await P().Tenant().countDocuments({ plan: req.params.key, status: { $ne: "deleted" } });
  if (inUse) throw bad(`${inUse} workspace(s) are on this plan. Move them to another plan or mark the plan inactive instead.`, 409);
  const ps = await tenancy.platformSettings();
  if (ps.defaultPlan === req.params.key) throw bad("This is the default plan for new sign-ups. Choose another default first.", 409);
  await P().Plan().deleteOne({ key: req.params.key });
  tenancy.invalidatePlans();
  await log(req, "plan.delete", { details: { key: req.params.key } });
  res.json({ success: true });
}));

// ── Platform settings ───────────────────────────────────────────────────────
const { encrypt } = require("../services/secretBox");
async function settingsView() {
  const ps = await tenancy.platformSettings({ fresh: true });
  const r = tenancy.platform();
  const smtp = await mailer.smtpConfig();
  const fromEnv = (adminValue, resolvedValue) => (!adminValue && resolvedValue ? "env" : adminValue ? "admin" : "none");
  return {
    ...ps,
    smtp: { ...ps.smtp, pass: "", passSet: !!ps.smtp?.pass, configured: smtp.configured, source: ps.smtp?.host ? "admin" : smtp.configured ? "env" : "none" },
    ai: { model: ps.ai.model, baseUrl: ps.ai.baseUrl, apiKey: "", apiKeySet: !!ps.ai.apiKey, configured: !!r.ai.apiKey, source: ps.ai.apiKey ? "admin" : r.ai.apiKey ? "env" : "none" },
    meta: { appId: ps.meta.appId, configId: ps.meta.configId, adsConfigId: ps.meta.adsConfigId, verifyToken: ps.meta.verifyToken, graphVersion: ps.meta.graphVersion, appSecret: "", appSecretSet: !!ps.meta.appSecret,
      embeddedReady: !!(r.meta.appId && r.meta.appSecret && r.meta.configId), adsReady: !!(r.meta.appId && r.meta.appSecret) },
    resolvedAppUrl: r.appUrl,
    storage: { enabled: ps.storage.enabled, bucket: ps.storage.bucket, region: ps.storage.region, accessKeyId: ps.storage.accessKeyId, secretAccessKey: "", secretSet: !!ps.storage.secretAccessKey,
      configured: !!(r.storage.bucket && r.storage.accessKeyId && r.storage.secretAccessKey), source: ps.storage.bucket ? "admin" : r.storage.bucket ? "env" : "none" },
    resolved: { publicUrl: r.publicUrl, publicUrlSource: fromEnv(ps.publicUrl, r.publicUrl), corsOrigins: r.corsOrigins, timezone: r.timezone, defaultCountryCode: r.defaultCountryCode },
    webhookUrl: r.publicUrl ? `${r.publicUrl}/webhooks/meta` : "",
    leadApiUrl: r.publicUrl ? `${r.publicUrl}/api/public/leads` : "",
    platformAi: { configured: !!r.ai.apiKey },
    publicUrl: ps.publicUrl,
    legacySlug: tenancy.legacyTenant()?.slug || "",
  };
}
router.get("/platform/settings", wrap(async (req, res) => res.json({ success: true, settings: await settingsView() })));

const URL_RX = /^https?:\/\/[^\s/]+(\/[^\s]*)?$/i;
const cleanUrl = (v, label) => {
  const u = String(v || "").trim().replace(/\/+$/, "");
  if (u && !URL_RX.test(u)) throw bad(`${label} must start with http:// or https://`);
  return u;
};
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);

router.put("/platform/settings", wrap(async (req, res) => {
  const b = req.body || {};
  const cur = await tenancy.platformSettings({ fresh: true });
  const next = { ...cur, smtp: { ...cur.smtp }, ai: { ...cur.ai }, meta: { ...cur.meta }, storage: { ...cur.storage } };
  if (typeof b.platformName === "string" && b.platformName.trim()) next.platformName = b.platformName.trim().slice(0, 60);
  if (typeof b.supportEmail === "string") { const e = b.supportEmail.trim().toLowerCase(); if (e && !EMAIL.test(e)) throw bad("Support email is not valid"); next.supportEmail = e; }
  if (typeof b.logoUrl === "string") next.logoUrl = cleanUrl(b.logoUrl, "Logo URL");
  if (typeof b.primaryColor === "string") { if (b.primaryColor && !/^#[0-9a-f]{6}$/i.test(b.primaryColor)) throw bad("Brand colour must look like #2563eb"); next.primaryColor = b.primaryColor || "#2563eb"; }
  if (typeof b.appUrl === "string") next.appUrl = cleanUrl(b.appUrl, "CRM web address");
  if (typeof b.publicUrl === "string") next.publicUrl = cleanUrl(b.publicUrl, "Public API address");
  if (b.corsOrigins !== undefined) {
    const list = (Array.isArray(b.corsOrigins) ? b.corsOrigins : String(b.corsOrigins).split(",")).map((o) => String(o).trim().replace(/\/+$/, "")).filter(Boolean);
    for (const o of list) if (o !== "*" && !URL_RX.test(o)) throw bad(`"${o}" is not a valid origin — use https://crm.example.com`);
    next.corsOrigins = list;
  }
  if (typeof b.timezone === "string") {
    const tz = b.timezone.trim();
    if (tz) { try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch { throw bad("Unknown timezone — use a name like Asia/Kolkata"); } }
    next.timezone = tz;
  }
  if (b.defaultCountryCode !== undefined) next.defaultCountryCode = String(b.defaultCountryCode || "").replace(/\D/g, "").slice(0, 4);
  for (const k of ["signupEnabled", "requireEmailVerification", "aiSharing"]) if (b[k] !== undefined) next[k] = !!b[k];
  if (b.trialDays !== undefined) next.trialDays = Math.min(365, Math.max(0, Math.floor(Number(b.trialDays) || 0)));
  if (b.currency !== undefined) next.currency = String(b.currency || "INR").toUpperCase().slice(0, 3);
  if (b.defaultPlan !== undefined) {
    if (!(await P().Plan().exists({ key: b.defaultPlan }))) throw bad("Unknown default plan");
    next.defaultPlan = b.defaultPlan;
  }
  if (b.smtp && typeof b.smtp === "object") {
    const s = b.smtp;
    if (typeof s.host === "string") next.smtp.host = str(s.host);
    if (s.port !== undefined) next.smtp.port = Math.min(65535, Math.max(1, Number(s.port) || 587));
    if (s.secure !== undefined) next.smtp.secure = !!s.secure;
    if (typeof s.user === "string") next.smtp.user = str(s.user);
    if (typeof s.from === "string") next.smtp.from = str(s.from);
    if (typeof s.pass === "string" && s.pass) next.smtp.pass = encrypt(s.pass);
    if (s.clearPass) next.smtp.pass = "";
  }
  if (b.ai && typeof b.ai === "object") {
    if (typeof b.ai.apiKey === "string" && b.ai.apiKey.trim()) next.ai.apiKey = encrypt(b.ai.apiKey.trim());
    if (b.ai.clearApiKey) next.ai.apiKey = "";
    if (typeof b.ai.model === "string") next.ai.model = str(b.ai.model, 80);
    if (typeof b.ai.baseUrl === "string") next.ai.baseUrl = cleanUrl(b.ai.baseUrl, "AI endpoint");
  }
  if (b.meta && typeof b.meta === "object") {
    const m = b.meta;
    if (typeof m.appId === "string") { const v = m.appId.trim(); if (v && !/^\d{5,25}$/.test(v)) throw bad("Meta App ID is the numeric id of your app"); next.meta.appId = v; }
    if (typeof m.configId === "string") { const v = m.configId.trim(); if (v && !/^\d{5,25}$/.test(v)) throw bad("Configuration ID is a number (Facebook Login for Business → Configurations)"); next.meta.configId = v; }
    if (typeof m.adsConfigId === "string") { const v = m.adsConfigId.trim(); if (v && !/^\d{5,25}$/.test(v)) throw bad("Meta Ads configuration ID is a number (Facebook Login for Business → Configurations)"); next.meta.adsConfigId = v; }
    if (typeof m.appSecret === "string" && m.appSecret.trim()) next.meta.appSecret = encrypt(m.appSecret.trim());
    if (m.clearAppSecret) next.meta.appSecret = "";
    if (typeof m.verifyToken === "string") { const v = m.verifyToken.trim(); if (v && v.length < 8) throw bad("Verify token must be at least 8 characters"); next.meta.verifyToken = v; }
    if (m.regenerateVerifyToken) next.meta.verifyToken = require("../services/secretBox").randomToken(18);
    if (typeof m.graphVersion === "string" && m.graphVersion.trim()) { if (!/^v\d{1,2}\.\d$/.test(m.graphVersion.trim())) throw bad("Graph API version looks like v24.0"); next.meta.graphVersion = m.graphVersion.trim(); }
  }
  if (b.storage && typeof b.storage === "object") {
    const st = b.storage;
    if (st.enabled !== undefined) next.storage.enabled = !!st.enabled;
    if (typeof st.bucket === "string") { const v = st.bucket.trim(); if (v && !/^[a-z0-9][a-z0-9.\-]{1,61}[a-z0-9]$/.test(v)) throw bad("Not a valid S3 bucket name"); next.storage.bucket = v; }
    if (typeof st.region === "string") next.storage.region = str(st.region, 40);
    if (typeof st.accessKeyId === "string") next.storage.accessKeyId = str(st.accessKeyId, 128);
    if (typeof st.secretAccessKey === "string" && st.secretAccessKey.trim()) next.storage.secretAccessKey = encrypt(st.secretAccessKey.trim());
    if (st.clearSecret) next.storage.secretAccessKey = "";
  }
  await P().PlatformConfig().updateOne({ key: "settings" }, { $set: { value: next, updatedBy: req.admin.email } }, { upsert: true });
  tenancy.invalidateSettings();
  const masked = { ...next, smtp: { ...next.smtp, pass: next.smtp.pass ? "(set)" : "" }, ai: { ...next.ai, apiKey: next.ai.apiKey ? "(set)" : "" },
    meta: { ...next.meta, appSecret: next.meta.appSecret ? "(set)" : "", verifyToken: next.meta.verifyToken ? "(set)" : "" }, storage: { ...next.storage, secretAccessKey: next.storage.secretAccessKey ? "(set)" : "" } };
  await log(req, "platform.settings", { details: masked });
  res.json({ success: true, settings: await settingsView() });
}));

// Checks for the services the platform provides to every workspace.
router.post("/platform/settings/test/:what", rateLimit({ windowMs: 60 * 1000, max: 10, key: (r) => `ptest2:${r.ip}` }), wrap(async (req, res) => {
  await tenancy.platformSettings({ fresh: true });
  const r = tenancy.platform();
  const what = req.params.what;
  if (what === "ai") {
    if (!r.ai.apiKey) return res.json({ success: true, ok: false, message: "No platform AI key is set." });
    const t = await require("../services/connectorTests").runTest("ai", (k) => ({ OPENAI_API_KEY: r.ai.apiKey, OPENAI_CHAT_MODEL: r.ai.model, OPENAI_BASE_URL: r.ai.baseUrl }[k]));
    return res.json({ success: true, ok: !!t.ok, message: t.message });
  }
  if (what === "meta") {
    if (!r.meta.appId || !r.meta.appSecret) return res.json({ success: true, ok: false, message: "Enter the Meta App ID and App secret first." });
    const g = await require("../services/metaGraph").get("oauth/access_token", null, { client_id: r.meta.appId, client_secret: r.meta.appSecret, grant_type: "client_credentials" });
    return res.json({ success: true, ok: g.ok, message: g.ok ? `App ${r.meta.appId} accepted the App secret.${r.meta.configId ? "" : " Add the Embedded Signup configuration ID to enable one-click WhatsApp."}` : `Meta refused: ${g.error}` });
  }
  if (what === "storage") {
    const st = r.storage;
    if (!st.bucket || !st.accessKeyId || !st.secretAccessKey) return res.json({ success: true, ok: false, message: "Enter the bucket, region and access keys first." });
    try {
      const aws = require("@aws-sdk/client-s3");
      const c = new aws.S3Client({ region: st.region, credentials: { accessKeyId: st.accessKeyId, secretAccessKey: st.secretAccessKey } });
      await c.send(new aws.HeadBucketCommand({ Bucket: st.bucket }));
      return res.json({ success: true, ok: true, message: `Bucket “${st.bucket}” is reachable.` });
    } catch (e) { return res.json({ success: true, ok: false, message: `S3 refused: ${e.name || e.message}` }); }
  }
  throw bad("Unknown test", 404);
}));

router.post("/platform/settings/test-email", rateLimit({ windowMs: 60 * 1000, max: 5, key: (r) => `ptest:${r.ip}` }), wrap(async (req, res) => {
  const to = String(req.body?.to || req.admin.email).trim();
  if (!EMAIL.test(to)) throw bad("Enter a valid email address");
  const v = await mailer.verifyConnection();
  if (!v.ok) return res.json({ success: true, ok: false, message: v.message });
  const r = await mailer.send({ to, subject: "Test email", title: "It works!", body: "Your platform can send email (sign-up confirmations and password resets)." });
  res.json({ success: true, ok: r.sent, message: r.sent ? `Test email sent to ${to}.` : r.reason });
}));

// ── Platform admins ─────────────────────────────────────────────────────────
router.get("/platform/admins", wrap(async (req, res) => {
  res.json({ success: true, admins: await P().PlatformAdmin().find({}).sort({ role: -1, email: 1 }).lean().then((l) => l.map(({ password, ...a }) => a)) });
}));
router.post("/platform/admins", ownerOnly, wrap(async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!EMAIL.test(email)) throw bad("Enter a valid email address.");
  const weak = passwords.strengthError(req.body?.password, { email });
  if (weak) throw bad(weak);
  if (await P().PlatformAdmin().exists({ email })) throw bad("That admin already exists.", 409);
  const a = await P().PlatformAdmin().create({ email, name: String(req.body?.name || "").trim().slice(0, 60), password: await passwords.hash(String(req.body.password)), role: req.body?.role === "owner" ? "owner" : "admin" });
  await log(req, "admin.create", { details: { email, role: a.role } });
  res.status(201).json({ success: true, admin: a.toJSON() });
}));
router.patch("/platform/admins/:id", ownerOnly, wrap(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw bad("Admin not found", 404);
  const a = await P().PlatformAdmin().findById(req.params.id).select("+password");
  if (!a) throw bad("Admin not found", 404);
  const b = req.body || {};
  if (String(a._id) === req.admin.id && (b.active === false || (b.role && b.role !== "owner"))) throw bad("You cannot deactivate or demote yourself.");
  if (b.name !== undefined) a.name = String(b.name).trim().slice(0, 60);
  if (b.role !== undefined) a.role = b.role === "owner" ? "owner" : "admin";
  if (b.active !== undefined) a.active = !!b.active;
  if (b.password) { const weak = passwords.strengthError(b.password, { email: a.email }); if (weak) throw bad(weak); a.password = await passwords.hash(String(b.password)); }
  await a.save();
  await log(req, "admin.update", { details: { email: a.email, role: a.role, active: a.active, password: b.password ? "(changed)" : undefined } });
  res.json({ success: true, admin: a.toJSON() });
}));
router.delete("/platform/admins/:id", ownerOnly, wrap(async (req, res) => {
  if (req.params.id === req.admin.id) throw bad("You cannot delete your own account.");
  if (!mongoose.isValidObjectId(req.params.id)) throw bad("Admin not found", 404);
  const a = await P().PlatformAdmin().findByIdAndDelete(req.params.id);
  if (!a) throw bad("Admin not found", 404);
  await log(req, "admin.delete", { details: { email: a.email } });
  res.json({ success: true });
}));

// ── Audit log ───────────────────────────────────────────────────────────────
router.get("/platform/audit", wrap(async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const filter = {};
  if (req.query.tenant && mongoose.isValidObjectId(req.query.tenant)) filter.tenantId = req.query.tenant;
  if (req.query.action) filter.action = new RegExp(`^${String(req.query.action).replace(/[^\w.]/g, "")}`);
  const [total, entries] = await Promise.all([
    P().Audit().countDocuments(filter),
    P().Audit().find(filter).sort({ createdAt: -1 }).skip((page - 1) * 50).limit(50).lean(),
  ]);
  res.json({ success: true, total, page, pages: Math.max(1, Math.ceil(total / 50)), entries });
}));

module.exports = router;
