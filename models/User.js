const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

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

// Passwords are stored as bcrypt hashes (older plain-text ones are upgraded on the next successful login).
const passwords = require("../services/passwords");
userSchema.pre("save", async function () {
  if (this.isModified("password") && this.password && !passwords.isHash(this.password)) this.password = await passwords.hash(this.password);
});
async function hashUpdate() {
  const u = this.getUpdate() || {};
  for (const target of [u, u.$set, u.$setOnInsert]) {
    if (target && typeof target.password === "string" && target.password && !passwords.isHash(target.password)) target.password = await passwords.hash(target.password);
  }
}
userSchema.pre("findOneAndUpdate", hashUpdate);
userSchema.pre("updateOne", hashUpdate);
userSchema.pre("updateMany", hashUpdate);

// Keeps the platform's email → workspace directory in sync (sign in with just an email).
require("../services/directory").attach(userSchema);

module.exports = { User: tenantModel("User", userSchema), ROLES };
