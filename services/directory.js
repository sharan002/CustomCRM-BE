// email → workspace directory (platform database). Lets people sign in with only their email and password:
// the login looks the email up here to find which workspace(s) it belongs to.
// Kept in sync automatically by hooks on the User schema (models/User.js); `syncTenant` rebuilds one workspace.
const tenancy = require("./tenancy");

const P = () => require("../models/platform");
const LOGIN_ROLES = new Set(["admin", "user", "hr"]);
const realEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e || "") && !/@employee\.local$/i.test(e);

function tenantIdFor(doc) {
  const dbName = doc?.db?.name || doc?.constructor?.db?.name;
  return (dbName && tenancy.tenantIdForDb(dbName)) || tenancy.currentTenant()?.id || null;
}

async function upsertUser(user, tenantId) {
  if (!tenancy.isReady() || !user || !tenantId) return;
  const A = P().Account();
  if (!LOGIN_ROLES.has(user.role) || !realEmail(user.useremail)) {
    await A.deleteMany({ tenantId, userId: user._id });
    return;
  }
  // the email may have changed: drop the user's old rows first
  await A.deleteMany({ tenantId, userId: user._id, email: { $ne: user.useremail } });
  const up = () => A.updateOne(
    { email: user.useremail, tenantId },
    { $set: { userId: user._id, username: user.username, role: user.role } },
    { upsert: true },
  );
  try { await up(); } catch (e) { if (e.code === 11000) await up(); else throw e; } // concurrent upsert race
}

async function removeUser(user, tenantId) {
  if (!tenancy.isReady() || !user || !tenantId) return;
  await P().Account().deleteMany({ tenantId, userId: user._id });
}

const quiet = (p) => p.catch((e) => console.error("directory sync failed:", e.message));

// Mongoose hooks — attached to the User schema before it is compiled.
function attach(schema) {
  schema.post("save", function (doc) { quiet(upsertUser(doc, tenantIdFor(doc))); });
  schema.post("findOneAndUpdate", async function (doc) {
    if (!doc) return;
    const tid = tenantIdFor({ db: this.model.db });
    const fresh = await this.model.findById(doc._id).lean().catch(() => null);
    quiet(fresh ? upsertUser(fresh, tid) : removeUser(doc, tid));
  });
  schema.post("findOneAndDelete", function (doc) { if (doc) quiet(removeUser(doc, tenantIdFor({ db: this.model.db }))); });
}

// Rebuilds the directory rows of the current workspace (run inside its context).
async function syncTenant() {
  const t = tenancy.currentTenant();
  if (!t) return 0;
  const { User } = require("../models");
  const users = await User.find({ role: { $in: [...LOGIN_ROLES] } }).select("useremail username role").lean();
  const A = P().Account();
  const keep = [];
  for (const u of users) {
    if (!realEmail(u.useremail)) continue;
    await upsertUser(u, t.id);
    keep.push(u._id);
  }
  await A.deleteMany({ tenantId: t.id, userId: { $nin: keep } });
  return keep.length;
}

// One row per workspace (duplicates are dropped, should a concurrent write ever have created one).
async function lookup(email) {
  const rows = await P().Account().find({ email: String(email || "").toLowerCase().trim() }).sort({ updatedAt: -1 }).lean();
  const seen = new Set();
  return rows.filter((r) => { const k = String(r.tenantId); if (seen.has(k)) return false; seen.add(k); return true; });
}

module.exports = { attach, syncTenant, lookup, upsertUser, removeUser, LOGIN_ROLES, realEmail };
