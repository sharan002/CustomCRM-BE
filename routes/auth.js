const router = require("express").Router();
// (passwords are stored/compared as plain text — local dev only)
const { User } = require("../models");
const { auth, signToken, rateLimit } = require("../middleware/auth");
const { getSettings, publicView } = require("../services/settings");

router.post("/login", rateLimit({ max: 25, key: (r) => `${r.ip}:login` }), async (req, res) => {
  try {
    const id = String(req.body.username || req.body.email || "").trim();
    const password = String(req.body.password || "");
    if (!id || !password) return res.json({ success: false, message: "Username and password are required" });
    const user = await User.findOne({
      $or: [{ username: id }, { useremail: id.toLowerCase() }],
      role: { $ne: "employee" },
    }).select("+password");
    if (!user || !user.password || user.active === false || user.password !== password) {
      return res.json({ success: false, message: "Invalid credentials" });
    }
    user.lastLoginAt = new Date();
    await user.save();
    const settings = await getSettings();
    res.json({ success: true, accessToken: signToken(user), user: user.toJSON(), settings: publicView(settings) });
  } catch (e) {
    console.error("login error:", e);
    res.status(500).json({ success: false, message: "Server error" });
  }
});

// Branding for the login screen (no secrets).
router.get("/public/brand", async (req, res) => {
  const { brand } = await getSettings();
  res.json({ success: true, brand: { name: brand.name, tagline: brand.tagline, logoUrl: brand.logoUrl, primaryColor: brand.primaryColor } });
});

router.get("/me", auth, async (req, res) => {
  const user = await User.findById(req.user.id);
  const settings = await getSettings();
  res.json({ success: true, user, settings: publicView(settings) });
});

router.post("/change-password", auth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 8) return res.status(400).json({ success: false, message: "New password must be at least 8 characters" });
  const user = await User.findById(req.user.id).select("+password");
  if (String(currentPassword || "") !== (user.password || "")) return res.status(400).json({ success: false, message: "Current password is wrong" });
  user.password = String(newPassword);
  await user.save();
  res.json({ success: true });
});

module.exports = router;
