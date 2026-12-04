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
    await require("../scripts/seed").bootstrap();
    // Credentials saved in Settings → Connectors override .env (a failure here must never stop the CRM from booting).
    await require("./connectors").init().catch((e) => console.error("⚠️  Connectors could not be loaded, using .env only:", e.message));
    require("../jobs").start();
  } catch (e) { started = false; throw e; }
}

module.exports = { connect, startServices, prepareDns };
