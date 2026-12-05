const router = require("express").Router();
const { User } = require("../models");
const { auth, signToken, rateLimit } = require("../middleware/auth");
const { getSettings, publicView } = require("../services/settings");
const tenancy = require("../services/tenancy");
const passwords = require("../services/passwords");
const directory = require("../services/directory");

// Signs a user in inside the CURRENT workspace context. Returns { ok, ... } and never throws for bad credentials.
async function attempt(id, password) {
  const user = await User.findOne({
    $or: [{ username: id }, { useremail: id.toLowerCase() }],
    role: { $ne: "employee" },
  }).select("+password");
  if (!user || !user.password || user.active === false || !(await passwords.verify(user.password, password))) return { ok: false };
  if (!passwords.isHash(user.password)) user.password = password; // upgraded to a bcrypt hash by the pre-save hook
  user.lastLoginAt = new Date();
  await user.save();
  const settings = await getSettings();
  return { ok: true, body: { success: true, accessToken: signToken(user), user: user.toJSON(), settings: publicView(settings) } };
}

function blocked(t) {
  if (t.status !== "active") return "This workspace has been suspended. Please contact support.";
  return null;
}

// POST /login { username | email, password, workspace? }
//   • workspace given            → sign in to that workspace
//   • an email                   → the workspace(s) it belongs to are looked up; when the same email + password
//                                  works in several, the client is asked to pick one (chooseWorkspace)
//   • a username (or no match)   → the main (legacy) workspace, exactly like before SaaS mode
router.post("/login", rateLimit({ max: 25, key: (r) => `${r.ip}:login` }), async (req, res) => {
  try {
    const id = String(req.body.username || req.body.email || "").trim();
    const password = String(req.body.password || "");
    const wanted = String(req.body.workspace || "").trim().toLowerCase();
    if (!id || !password) return res.json({ success: false, message: "Email and password are required" });
    const invalid = () => res.json({ success: false, message: "Invalid email or password" });

    if (!tenancy.isReady()) return res.status(503).json({ success: false, message: "The platform is still starting up — try again in a moment." });

    let candidates = [];
    if (wanted) {
      const t = await tenancy.getTenant({ slug: wanted });
      if (!t) return res.json({ success: false, message: "Workspace not found. Check the workspace address." });
      candidates = [t];
    } else {
      if (id.includes("@")) {
        for (const row of await directory.lookup(id)) {
          const t = await tenancy.getTenant({ id: String(row.tenantId) });
          if (t && !candidates.some((c) => c.id === t.id)) candidates.push(t);
        }
      }
      const legacy = tenancy.legacyTenant();
      if (legacy && !candidates.some((t) => t.id === legacy.id)) candidates.push(legacy);
    }

    const matches = [];
    for (const t of candidates) {
      const r = await tenancy.runAs(t, () => attempt(id, password));
      if (r.ok) matches.push({ t, r });
      if (matches.length && wanted) break;
    }
    if (!matches.length) return invalid();
    if (matches.length > 1) {
      return res.json({ success: false, chooseWorkspace: true, message: "This email belongs to more than one workspace — choose one.",
        workspaces: matches.map(({ t }) => ({ slug: t.slug, name: t.name })) });
    }
    const { t, r } = matches[0];
    const why = blocked(t);
    if (why) return res.json({ success: false, workspaceSuspended: true, message: why });
    const ps = await tenancy.platformSettings();
    if (ps.requireEmailVerification && !t.emailVerified && t.ownerEmail === r.body.user.useremail && (await require("../services/mailer").smtpConfig()).configured) {
      return res.json({ success: false, verificationRequired: true, message: "Please confirm your email address first — check your inbox for the link we sent." });
    }
    res.json({ ...r.body, workspace: { slug: t.slug, name: t.name } });
  } catch (e) {
    console.error("login error:", e);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Branding for the sign-in screen (no secrets): the platform's own brand, or a workspace's via /t/<slug>/public/brand.
router.get("/public/brand", async (req, res) => {
  const ps = tenancy.isReady() ? await tenancy.platformSettings() : null;
  const platform = ps ? { name: ps.platformName, signupEnabled: !!ps.signupEnabled } : null;
  if (tenancy.currentTenant() && req.tenantVia === "path") {
    const { brand } = await getSettings();
    return res.json({ success: true, brand: { name: brand.name, tagline: brand.tagline, logoUrl: brand.logoUrl, primaryColor: brand.primaryColor }, platform });
  }
  if (!ps) { // first-run setup still open
    return res.json({ success: true, brand: { name: "CRM", tagline: "", logoUrl: "", primaryColor: "#2563eb" }, platform: null });
  }
  res.json({ success: true, brand: { name: ps.platformName, tagline: "", logoUrl: ps.logoUrl || "", primaryColor: ps.primaryColor || "#2563eb" }, platform });
});

router.get("/me", auth, async (req, res) => {
  const user = await User.findById(req.user.id);
  const settings = await getSettings();
  res.json({ success: true, user, settings: publicView(settings), impersonatedBy: req.user.impersonatedBy || null });
});

router.post("/change-password", auth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 8) return res.status(400).json({ success: false, message: "New password must be at least 8 characters" });
  const user = await User.findById(req.user.id).select("+password");
  if (!(await passwords.verify(user.password || "", String(currentPassword || "")))) return res.status(400).json({ success: false, message: "Current password is wrong" });
  user.password = String(newPassword);
  await user.save();
  res.json({ success: true });
});

module.exports = router;
