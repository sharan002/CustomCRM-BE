// Public SaaS endpoints: sign-up, password reset, email verification and the plans shown on the sign-up page.
//   GET  /saas/config                 platform name, whether sign-up is open, public plans
//   POST /saas/check-slug             is a workspace address free?
//   POST /saas/signup                 create a workspace + its admin, and sign in
//   POST /saas/forgot-password        email a reset link (always answers success — no account probing)
//   POST /saas/reset-password         set a new password with that link
//   POST /saas/verify-email           confirm the owner's email address
//   POST /account/resend-verification (signed in) send the confirmation email again
const router = require("express").Router();
const tenancy = require("../services/tenancy");
const provision = require("../services/provision");
const directory = require("../services/directory");
const passwords = require("../services/passwords");
const { auth, signToken, rateLimit } = require("../middleware/auth");

const P = () => require("../models/platform");
const ready = (req, res, next) => (tenancy.isReady() ? next() : res.status(503).json({ success: false, message: "The platform is still starting up — try again in a moment." }));
const limit = (name, max, windowMs = 60 * 60 * 1000) => rateLimit({ windowMs, max, key: (req) => `saas:${name}:${req.ip}` });

router.get("/saas/config", ready, async (req, res) => {
  const ps = await tenancy.platformSettings();
  const plans = (await tenancy.plans()).filter((p) => p.public && p.active !== false)
    .map(({ key, name, description, price, currency, interval, maxUsers, maxLeads, features }) => ({ key, name, description, price, currency, interval, maxUsers, maxLeads, features }));
  res.json({ success: true, platformName: ps.platformName, supportEmail: ps.supportEmail, signupEnabled: !!ps.signupEnabled,
    requireEmailVerification: !!ps.requireEmailVerification, trialDays: Number(ps.trialDays) || 0, defaultPlan: ps.defaultPlan, plans });
});

router.post("/saas/check-slug", ready, limit("slug", 120), async (req, res) => {
  const slug = String(req.body?.slug || "").trim().toLowerCase();
  if (!tenancy.validSlug(slug) || slug === tenancy.legacyTenant()?.slug) return res.json({ success: true, available: false, message: "Use 3–30 lowercase letters, numbers or hyphens." });
  res.json({ success: true, available: !(await P().Tenant().exists({ slug })) });
});

router.post("/saas/signup", ready, limit("signup", 10), async (req, res) => {
  try {
    const ps = await tenancy.platformSettings();
    if (!ps.signupEnabled) return res.status(403).json({ success: false, message: "New sign-ups are closed at the moment." });
    const b = req.body || {};
    if (b.website) return res.status(400).json({ success: false, message: "Sign-up failed." }); // honeypot field (bots fill it)
    const plan = (await tenancy.plans()).find((p) => p.key === b.plan && p.public && p.active !== false);
    const { tenant, user } = await provision.createWorkspace(b, {
      planKey: plan?.key, ip: req.ip, userAgent: req.get("user-agent"), source: "signup",
    });
    const mail = provision.sendVerification(req, { email: user.useremail, tenant, userId: user._id, name: b.name }).catch(() => {});
    // verification is only enforced when the platform can actually send email
    if (ps.requireEmailVerification && (await require("../services/mailer").smtpConfig()).configured) {
      await mail;
      return res.status(201).json({ success: true, verificationRequired: true, workspace: { slug: tenant.slug, name: tenant.name },
        message: `We sent a confirmation link to ${user.useremail}. Confirm your email, then sign in.` });
    }
    const body = await tenancy.runAs(tenant, async () => {
      const S = require("../services/settings");
      return { accessToken: signToken(user), user: user.toJSON(), settings: S.publicView(await S.getSettings({ fresh: true })) };
    });
    res.status(201).json({ success: true, ...body, workspace: { slug: tenant.slug, name: tenant.name } });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ success: false, message: e.message });
    if (e.code === 11000) return res.status(409).json({ success: false, message: "An account or workspace with those details already exists." });
    console.error("signup failed:", e);
    const detail = process.env.NODE_ENV !== "production" && e.message ? ` (${e.message})` : "";
    res.status(500).json({ success: false, message: `Could not create your workspace. Please try again.${detail}` });
  }
});

router.post("/saas/forgot-password", ready, limit("forgot", 10), async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const wanted = String(req.body?.workspace || "").trim().toLowerCase();
  const done = () => res.json({ success: true, message: "If an account exists for that email, a reset link is on its way." });
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return done();
  try {
    const rows = await directory.lookup(email);
    for (const row of rows) {
      const t = await tenancy.getTenant({ id: String(row.tenantId) });
      if (!t || t.status !== "active" || (wanted && t.slug !== wanted)) continue;
      await provision.sendReset(req, { email, tenant: t, userId: row.userId });
    }
  } catch (e) { console.error("forgot-password failed:", e.message); }
  done();
});

router.post("/saas/reset-password", ready, limit("reset", 20), async (req, res) => {
  const password = String(req.body?.password || "");
  const weak = passwords.strengthError(password);
  if (weak) return res.status(400).json({ success: false, message: weak });
  const tok = await provision.consumeToken("reset", String(req.body?.token || ""));
  if (!tok) return res.status(400).json({ success: false, message: "This reset link is invalid or has expired. Ask for a new one." });
  const t = await tenancy.getTenant({ id: String(tok.tenantId) });
  if (!t) return res.status(400).json({ success: false, message: "This workspace no longer exists." });
  const ok = await tenancy.runAs(t, async () => {
    const { User } = require("../models");
    const u = await User.findById(tok.userId).select("+password");
    if (!u || u.useremail !== tok.email) return false;
    u.password = password;
    await u.save();
    return true;
  });
  if (!ok) return res.status(400).json({ success: false, message: "This account no longer exists." });
  await P().audit(tok.email, "user.password_reset", { tenant: t, ip: req.ip });
  res.json({ success: true, message: "Password updated — you can sign in now.", workspace: { slug: t.slug, name: t.name } });
});

router.post("/saas/verify-email", ready, limit("verify", 30), async (req, res) => {
  const tok = await provision.consumeToken("verify", String(req.body?.token || ""));
  if (!tok) return res.status(400).json({ success: false, message: "This confirmation link is invalid or has expired." });
  await P().Tenant().updateOne({ _id: tok.tenantId, "owner.email": tok.email }, { $set: { emailVerified: true } });
  tenancy.forget(tok.tenantId);
  res.json({ success: true, message: "Email confirmed — thank you!" });
});

// Signed-in routes: mounted AFTER the workspace middleware (server.js), so they run inside the user's workspace.
const account = require("express").Router();
account.post("/account/resend-verification", auth, limit("resend", 5), async (req, res) => {
  const t = tenancy.currentTenant();
  if (!t || t.legacy || t.emailVerified) return res.json({ success: true, alreadyVerified: true });
  const r = await provision.sendVerification(req, { email: req.user.email, tenant: t, userId: req.user.id });
  res.json({ success: true, sent: r.sent, message: r.sent ? `Confirmation email sent to ${req.user.email}.` : "Email is not set up on the platform yet." });
});

// Plan & usage of the signed-in user's workspace (Settings → Plan & billing).
account.get("/account/workspace", auth, async (req, res) => {
  const t = tenancy.currentTenant();
  if (!t) return res.status(404).json({ success: false, message: "No workspace" });
  const { User, Lead } = require("../models");
  const { SEAT_ROLES } = require("../services/plans");
  const [users, leads] = await Promise.all([User.countDocuments({ role: { $in: SEAT_ROLES }, active: { $ne: false } }), Lead.estimatedDocumentCount()]);
  const ps = tenancy.isReady() ? await tenancy.platformSettings() : {};
  const plans = t.legacy ? [] : (await tenancy.plans()).filter((p) => p.public && p.active !== false)
    .map(({ key, name, description, price, currency, interval, maxUsers, maxLeads, features }) => ({ key, name, description, price, currency, interval, maxUsers, maxLeads, features }));
  res.json({ success: true, workspace: tenancy.publicWorkspace(), usage: { users, leads }, plans, supportEmail: ps.supportEmail || "", platformName: ps.platformName || "",
    emailVerified: t.emailVerified, ownerEmail: req.user.role === "admin" ? t.ownerEmail : undefined });
});

module.exports = router;
module.exports.account = account;
