const router = require("express").Router();
// (passwords are stored as plain text — local dev only)
const { User, Lead } = require("../models");
const { auth, requireAdmin } = require("../middleware/auth");
const { normalizePhone } = require("../services/phone");
const { dateString } = require("../services/time");
const plans = require("../services/plans");

const HHMM = /^\d{1,2}:\d{2}$/;

// Basic roster every logged-in user needs (assignee pickers, chat…).
router.get("/users", auth, async (req, res) => {
  const users = await User.find({ role: { $in: ["admin", "user", "hr"] }, active: { $ne: false } }).sort({ username: 1 }).select("username role").lean();
  res.json({ success: true, users });
});

router.get("/staff", auth, requireAdmin, async (req, res) => {
  const staff = await User.find({}).sort({ username: 1 }).select("-__v").lean();
  res.json({ success: true, staff });
});

router.post("/staff", auth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const role = ["admin", "user", "hr", "employee"].includes(b.role) ? b.role : "user";
    const phone = normalizePhone(b.userNumber);
    if (!b.username || !phone) return res.status(400).json({ success: false, message: "Name and phone number are required" });
    if (role === "employee") {
      if (!HHMM.test(b.shiftStart || "") || !HHMM.test(b.shiftEnd || "")) return res.status(400).json({ success: false, message: "Employees need login and logout time (HH:mm)" });
    } else {
      if (!b.useremail) return res.status(400).json({ success: false, message: "Email is required" });
      if (!b.password || String(b.password).length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters" });
      await plans.assertCanAddUser(); // SaaS plan seat limit (CRM logins only; attendance-only employees are free)
    }
    const user = await User.create({
      username: String(b.username).trim(),
      useremail: role === "employee" ? `employee-${phone}@employee.local` : String(b.useremail).toLowerCase().trim(),
      userNumber: phone,
      ...(role === "employee" ? { shiftStart: b.shiftStart, shiftEnd: b.shiftEnd, attendanceEnabled: true, attendanceStart: dateString() } : { password: String(b.password) }),
      role,
      ...(role !== "employee" && b.attendanceEnabled && HHMM.test(b.shiftStart || "") && HHMM.test(b.shiftEnd || "")
        ? { attendanceEnabled: true, attendanceStart: dateString(), shiftStart: b.shiftStart, shiftEnd: b.shiftEnd } : {}),
      ...(b.reviewEnabled !== undefined ? { reviewEnabled: !!b.reviewEnabled } : {}),
      ...(b.trainingEnabled !== undefined ? { trainingEnabled: !!b.trainingEnabled } : {}),
    });
    res.status(201).json({ success: true, user });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ success: false, message: `A user with that ${Object.keys(e.keyPattern || {})[0] || "value"} already exists` });
    if (e.code === "PLAN_LIMIT") return res.status(402).json({ success: false, message: e.message, upgradeRequired: true });
    res.status(500).json({ success: false, message: "Failed to create user" });
  }
});

router.put("/staff/:id", auth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const before = await User.findById(req.params.id).lean();
    if (!before) return res.status(404).json({ success: false, message: "User not found" });
    const u = {};
    if (b.username !== undefined && String(b.username).trim()) u.username = String(b.username).trim();
    if (b.useremail !== undefined) u.useremail = String(b.useremail).toLowerCase().trim();
    if (b.userNumber !== undefined) u.userNumber = normalizePhone(b.userNumber);
    if (b.password) { if (String(b.password).length < 8) return res.status(400).json({ success: false, message: "Password must be at least 8 characters" }); u.password = String(b.password); }
    if (b.role !== undefined && ["admin", "user", "hr", "employee"].includes(b.role)) u.role = b.role;
    if (b.active !== undefined) {
      if (String(before._id) === req.user.id && !b.active) return res.status(400).json({ success: false, message: "You cannot deactivate your own account" });
      u.active = !!b.active;
    }
    if (b.reviewEnabled !== undefined) u.reviewEnabled = !!b.reviewEnabled;
    if (b.trainingEnabled !== undefined) u.trainingEnabled = !!b.trainingEnabled;
    if (b.shiftStart !== undefined && HHMM.test(b.shiftStart)) u.shiftStart = b.shiftStart;
    if (b.shiftEnd !== undefined && HHMM.test(b.shiftEnd)) u.shiftEnd = b.shiftEnd;
    if (b.attendanceEnabled !== undefined) {
      u.attendanceEnabled = !!b.attendanceEnabled;
      if (b.attendanceEnabled && !before.attendanceStart) u.attendanceStart = dateString();
    }
    // re-activating a login, or turning an attendance-only employee into a login, takes a plan seat
    const seat = (r, a) => plans.SEAT_ROLES.includes(r) && a !== false;
    if (!seat(before.role, before.active) && seat(u.role ?? before.role, u.active ?? before.active)) await plans.assertCanAddUser();
    const user = await User.findByIdAndUpdate(req.params.id, { $set: u }, { new: true, runValidators: true });
    // Leads are linked by username — carry them over on rename.
    if (u.username && u.username !== before.username) await Lead.updateMany({ assignedTo: before.username }, { $set: { assignedTo: u.username } });
    res.json({ success: true, user });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ success: false, message: `A user with that ${Object.keys(e.keyPattern || {})[0] || "value"} already exists` });
    if (e.code === "PLAN_LIMIT") return res.status(402).json({ success: false, message: e.message, upgradeRequired: true });
    res.status(500).json({ success: false, message: "Failed to update user" });
  }
});

router.delete("/staff/:id", auth, requireAdmin, async (req, res) => {
  if (req.user.id === req.params.id) return res.status(400).json({ success: false, message: "You cannot delete your own account" });
  const user = await User.findByIdAndDelete(req.params.id);
  if (!user) return res.status(404).json({ success: false, message: "User not found" });
  const orphaned = await Lead.countDocuments({ assignedTo: user.username });
  res.json({ success: true, message: "User deleted", orphanedLeads: orphaned });
});

module.exports = router;
