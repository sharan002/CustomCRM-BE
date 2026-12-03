const mongoose = require("mongoose");

// Roles
//   admin    – full access, settings, all leads
//   user     – sales rep: sees only the leads assigned to them
//   hr       – HR portal + employees; no lead access
//   employee – attendance-only account (cannot log in to the CRM)
const ROLES = ["admin", "user", "hr", "employee"];

// NOTE: field names `username` / `useremail` / `userNumber` are kept because the
// Attendance and HR modules (and Meta/WhatsApp helpers) were written against them.
const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true },
  useremail: { type: String, unique: true, required: true, lowercase: true, trim: true },
  userNumber: { type: String, required: true, unique: true, trim: true },
  password: { type: String, select: false },
  role: { type: String, enum: ROLES, default: "user" },
  active: { type: Boolean, default: true },

  // Employees / attendance
  shiftStart: { type: String },
  shiftEnd: { type: String },
  attendanceEnabled: { type: Boolean, default: false },
  attendanceStart: { type: String },

  // AI review meeting / sales training participation
  reviewEnabled: { type: Boolean, default: true },
  trainingEnabled: { type: Boolean, default: true },
  lastLoginAt: { type: Date },
}, { timestamps: true });

userSchema.set("toJSON", {
  transform: (_doc, ret) => { delete ret.password; return ret; },
});

module.exports = { User: mongoose.models.User || mongoose.model("User", userSchema), ROLES };
