// Steps that must run once a database connection exists — shared by the normal boot and by the first-run wizard
// (which connects after the server is already listening).
const mongoose = require("mongoose");
const env = require("../config/env");

// Node's built-in resolver (c-ares) can refuse SRV lookups behind some Windows/ISP/VPN DNS setups
// ("querySrv ECONNREFUSED"). For mongodb+srv:// URIs, use public resolvers (override via DNS_SERVERS).
function prepareDns(uri) {
  if (!/^mongodb\+srv:/i.test(uri || "")) return;
  const servers = (process.env.DNS_SERVERS || "8.8.8.8,1.1.1.1").split(",").map((s) => s.trim()).filter(Boolean);
  try { require("dns").setServers(servers); } catch (e) { console.warn("⚠️ Could not set DNS servers:", e.message); }
}

async function connect(uri = env.mongoUri) {
  mongoose.set("strictQuery", false);
  prepareDns(uri);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 30000 });
}

let started = false;
async function startServices() {
  if (started) return;
  started = true;
  try {
    const tenancy = require("./tenancy");
    // SaaS: the platform database; a database that already held a CRM is registered as a workspace.
    await tenancy.init();
    if (tenancy.legacyTenant()) {
      await tenancy.runLegacy(() => require("../scripts/seed").bootstrap());
      await adoptLegacyEnv();
    }
    await bootstrapPlatformOwner();
    // Per workspace, in the background: email → workspace directory, its own webhook verify token, webhook routing.
    tenancy.forEachTenant(prepareWorkspace, { label: "workspace check" })
      .catch((e) => console.error("workspace check failed:", e.message));
    require("../jobs").start();
  } catch (e) { started = false; throw e; }
}

// Before SaaS mode the CRM kept its WhatsApp / Meta / AI keys in .env. Workspaces never read .env, so the first
// start copies those values into the main workspace's own database (once; Connectors shows and edits them).
async function adoptLegacyEnv() {
  const P = require("../models/platform");
  const tenancy = require("./tenancy");
  if (await P.PlatformConfig().exists({ key: "migration:legacy-env" })) return;
  const keys = await tenancy.runLegacy(() => require("./connectors").adoptEnvValues("migration"));
  await P.PlatformConfig().create({ key: "migration:legacy-env", value: { keys, at: new Date() }, updatedBy: "system" });
  if (keys.length) console.log(`🔁 Main workspace: copied ${keys.length} connector value(s) from .env into its own settings (${keys.join(", ")})`);
}

async function prepareWorkspace() {
  const tenancy = require("./tenancy");
  const t = tenancy.currentTenant();
  await require("./directory").syncTenant();
  const cfg = tenancy.store().config || {};
  if (!cfg.WA_VERIFY_TOKEN) {
    // every workspace has its own webhook verification code from the start
    await require("./connectors").saveValues({ WA_VERIFY_TOKEN: require("./secretBox").randomToken(18) }, { by: "system" });
  } else {
    await require("./routing").sync(t, cfg);
  }
}

// The SaaS admin panel's first owner: from PLATFORM_ADMIN_EMAIL / PLATFORM_ADMIN_PASSWORD, or claimed in the browser
// (#/admin) with the setup code printed below.
async function bootstrapPlatformOwner() {
  const P = require("../models/platform");
  if (await P.PlatformAdmin().exists({})) return;
  const email = String(process.env.PLATFORM_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = process.env.PLATFORM_ADMIN_PASSWORD || "";
  if (email && password.length >= 8) {
    await P.PlatformAdmin().create({ email, name: "Owner", password: await require("./passwords").hash(password), role: "owner" });
    console.log(`👑 SaaS admin panel owner created: ${email}`);
    return;
  }
  const setup = require("./setup");
  console.log("");
  console.log("👑 SaaS ADMIN PANEL — no owner yet. Open the CRM at  #/admin  to create it.");
  console.log(`    Setup code: ${setup.ensureCode()}   (not needed when opened on this machine in development)`);
  console.log("");
}

module.exports = { connect, startServices, prepareDns };
