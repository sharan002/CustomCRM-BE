// Creating / deleting SaaS workspaces and the one-time email links (verify email, reset password).
const crypto = require("crypto");
const mongoose = require("mongoose");
const tenancy = require("./tenancy");
const passwords = require("./passwords");
const directory = require("./directory");
const mailer = require("./mailer");

const P = () => require("../models/platform");
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function validate(b = {}) {
  const company = String(b.companyName || b.company || "").trim();
  const name = String(b.name || "").trim();
  const email = String(b.email || "").trim().toLowerCase();
  const password = String(b.password || "");
  const phone = require("./phone").normalizePhone(b.phone);
  const website = String(b.companyWebsite || "").trim().slice(0, 200);
  if (company.length < 2 || company.length > 80 || /[\r\n\0<>]/.test(company)) return { error: "Enter your company name (2–80 characters)." };
  if (name.length < 2 || name.length > 60 || /[\r\n\0<>]/.test(name)) return { error: "Enter your name (2–60 characters)." };
  if (!EMAIL.test(email) || email.length > 120) return { error: "Enter a valid email address." };
  if (b.phone && !/^\d{8,15}$/.test(phone)) return { error: "Enter a valid phone number with country code, or leave it empty." };
  const weak = passwords.strengthError(password, { email });
  if (weak) return { error: weak };
  return { company, name, email, password, phone, website };
}

// CRM usernames allow letters, numbers, space . _ -  (3–40 chars).
function usernameFrom(name, email) {
  let u = String(name || "").replace(/[^A-Za-z0-9._ -]/g, "").trim().slice(0, 40);
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{2,39}$/.test(u)) u = email.split("@")[0].replace(/[^A-Za-z0-9._-]/g, "").slice(0, 40);
  if (u.length < 3) u = `admin-${crypto.randomBytes(2).toString("hex")}`;
  return u;
}

async function uniqueSlug(wanted, company) {
  const Tenant = P().Tenant();
  let base = tenancy.slugify(wanted || company) || "workspace";
  if (base.length < 3) base = `${base}-crm`;
  if (tenancy.RESERVED_SLUGS.has(base) || base === tenancy.legacyTenant()?.slug) base = `${base}-crm`;
  for (let i = 0; i < 30; i++) {
    const s = i === 0 ? base : `${base.slice(0, 25)}-${i < 10 ? i + 1 : crypto.randomBytes(2).toString("hex")}`;
    if (tenancy.validSlug(s) && !(await Tenant.exists({ slug: s }))) return s;
  }
  throw new Error("Could not find a free workspace address");
}

// Creates the workspace, its database (default settings + the first admin) and the directory entry.
async function createWorkspace(input, { planKey, trialDays, source = "signup", ip = "", userAgent = "", actor = "signup", emailVerified = false } = {}) {
  const v = validate(input);
  if (v.error) throw Object.assign(new Error(v.error), { status: 400 });
  const ps = await tenancy.platformSettings();
  const planList = await tenancy.plans();
  const plan = planList.find((p) => p.key === (planKey || ps.defaultPlan) && p.active !== false) || planList.find((p) => p.active !== false);
  if (!plan) throw Object.assign(new Error("No plan is available for new workspaces."), { status: 503 });
  const days = Number(trialDays ?? ps.trialDays) || 0;

  const slug = await uniqueSlug(input.slug, v.company);
  const doc = await P().Tenant().create({
    slug, name: v.company, dbName: tenancy.newDbName(), plan: plan.key, status: "active",
    billing: { trialEndsAt: Number(plan.price) > 0 && days > 0 ? new Date(Date.now() + days * 86400000) : null, paidUntil: null },
    owner: { name: v.name, email: v.email, phone: v.phone }, emailVerified,
    signup: { ip, userAgent: String(userAgent || "").slice(0, 300), source },
  });
  const tenant = await tenancy.getTenant({ id: String(doc._id) });
  let user;
  try {
    user = await tenancy.runAs(tenant, async () => {
      const { User, Settings } = require("../models");
      const { buildDefaultSettings } = require("../config/defaults");
      const S = require("./settings");
      const defaults = buildDefaultSettings();
      await Settings.create({ key: "workspace", value: { ...defaults, brand: { ...defaults.brand, name: v.company, website: v.website }, onboarding: { completed: false } }, updatedBy: "system" });
      await S.getSettings({ fresh: true });
      // the workspace's own webhook verification code (used with the shared webhook address on the platform domain)
      await require("./connectors").saveValues({ WA_VERIFY_TOKEN: require("./secretBox").randomToken(18) }, { by: "system" });
      return User.create({
        username: usernameFrom(v.name, v.email), useremail: v.email,
        userNumber: v.phone || `0000${Date.now()}`.slice(-12),
        password: v.password, role: "admin",
      });
    });
    await directory.upsertUser(user.toObject(), tenant.id);
  } catch (e) {
    // roll back so a half-created workspace never lingers
    await P().Tenant().deleteOne({ _id: doc._id }).catch(() => {});
    await mongoose.connection.useDb(doc.dbName, { useCache: false }).dropDatabase().catch(() => {});
    tenancy.forget(doc._id);
    throw e;
  }
  await P().audit(actor, "workspace.create", { tenant, details: { plan: plan.key, owner: v.email, source }, ip });
  console.log(`🏢 Workspace "${slug}" created for ${v.email} (${plan.name}${tenant.access.trialEndsAt ? `, trial until ${tenant.access.trialEndsAt.toISOString().slice(0, 10)}` : ""})`);
  return { tenant, user };
}

async function dropWorkspace(tenantDoc) {
  if (tenantDoc.legacy) throw Object.assign(new Error("The main workspace cannot be deleted."), { status: 400 });
  await mongoose.connection.useDb(tenantDoc.dbName, { useCache: false }).dropDatabase();
}

// ── One-time email links ───────────────────────────────────────────────────
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

async function issueToken(type, { email, tenantId, userId }, ttlMs) {
  const raw = crypto.randomBytes(32).toString("base64url");
  await P().EmailToken().create({ type, tokenHash: sha(raw), email, tenantId, userId, expiresAt: new Date(Date.now() + ttlMs) });
  return raw;
}

async function consumeToken(type, raw) {
  const t = await P().EmailToken().findOneAndUpdate(
    { type, tokenHash: sha(raw || ""), usedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } }, { new: true },
  ).lean();
  return t;
}

async function appUrl(req) {
  await tenancy.platformSettings();
  const app = tenancy.platform().appUrl; // e.g. https://crm.botkovai.in (admin panel, else APP_URL)
  if (app) return app;
  const env = require("../config/env");
  const origin = req?.get?.("origin");
  if (origin && (env.corsOrigins.includes(origin) || env.corsOrigins.includes("*"))) return origin;
  return env.corsOrigins.find((o) => o !== "*") || "http://localhost:5173";
}

async function sendVerification(req, { email, tenant, userId, name }) {
  const ps = await tenancy.platformSettings();
  const raw = await issueToken("verify", { email, tenantId: tenant.id, userId }, 3 * 86400000);
  const link = `${await appUrl(req)}/#/verify-email?token=${encodeURIComponent(raw)}`;
  return mailer.send({
    to: email, subject: `Confirm your email for ${ps.platformName}`,
    title: `Welcome${name ? `, ${mailer.esc(name.split(" ")[0])}` : ""}!`,
    body: `Your workspace <b>${mailer.esc(tenant.name)}</b> is ready. Please confirm your email address.`,
    button: "Confirm email", link, footer: "This link expires in 3 days.",
  });
}

async function sendReset(req, { email, tenant, userId }) {
  const ps = await tenancy.platformSettings();
  const raw = await issueToken("reset", { email, tenantId: tenant.id, userId }, 60 * 60 * 1000);
  const link = `${await appUrl(req)}/#/reset-password?token=${encodeURIComponent(raw)}`;
  return mailer.send({
    to: email, subject: `Reset your ${ps.platformName} password`,
    title: "Reset your password",
    body: `Someone (hopefully you) asked to reset the password for <b>${mailer.esc(email)}</b> in the workspace <b>${mailer.esc(tenant.name)}</b>. If it was not you, ignore this email.`,
    button: "Choose a new password", link, footer: "This link expires in 1 hour and can be used once.",
  });
}

module.exports = { validate, createWorkspace, dropWorkspace, issueToken, consumeToken, sendVerification, sendReset, appUrl, usernameFrom, uniqueSlug };
