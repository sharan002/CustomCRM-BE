// Idempotent bootstrap — also runs automatically on every server start.
//   npm run seed          creates the first admin (from .env) + default workspace settings
const mongoose = require("mongoose");

const env = require("../config/env");
const { User, Settings } = require("../models");
const { buildDefaultSettings } = require("../config/defaults");

async function bootstrap() {
  if (!(await Settings.exists({ key: "workspace" }))) {
    await Settings.create({ key: "workspace", value: buildDefaultSettings(), updatedBy: "system" });
    console.log("🌱 Default workspace settings created");
  }
  const admins = await User.countDocuments({ role: "admin" });
  if (!admins) {
    if (!env.admin.password) {
      console.warn("⚠️  No admin exists yet — open the CRM in your browser and the setup wizard will create it (or set ADMIN_* in .env and restart).");
      return;
    }
    await User.create({
      username: env.admin.username, useremail: env.admin.email,
      userNumber: env.admin.phone || `0000${Date.now()}`.slice(-12),
      password: env.admin.password, role: "admin",
    });
    console.log(`🌱 First admin created: ${env.admin.username} (${env.admin.email}) — change the password after logging in`);
  }
}

module.exports = { bootstrap };

if (require.main === module) {
  const tenancy = require("../services/tenancy");
  mongoose.connect(env.mongoUri)
    .then(() => tenancy.init())
    .then(() => tenancy.runLegacy(bootstrap))
    .then(() => mongoose.disconnect()).catch((e) => { console.error(e); process.exit(1); });
}
