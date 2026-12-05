// Plan limits and feature gates for SaaS workspaces. The legacy workspace has no limits and every feature.
const tenancy = require("./tenancy");

const SEAT_ROLES = ["admin", "user", "hr"];

function limitError(message, extra = {}) {
  return Object.assign(new Error(message), { status: 402, code: "PLAN_LIMIT", upgradeRequired: true, ...extra });
}

// Throws (402) when adding `adding` CRM logins would exceed the plan.
async function assertCanAddUser(adding = 1) {
  const t = tenancy.currentTenant();
  if (!t || t.legacy || !t.limits.maxUsers) return;
  const { User } = require("../models");
  const used = await User.countDocuments({ role: { $in: SEAT_ROLES }, active: { $ne: false } });
  if (used + adding > t.limits.maxUsers) {
    throw limitError(`Your ${t.plan?.name || "current"} plan includes ${t.limits.maxUsers} user${t.limits.maxUsers === 1 ? "" : "s"}. Deactivate a user or upgrade your plan to add more.`, { limit: "maxUsers" });
  }
}

async function assertCanAddLead(adding = 1) {
  const t = tenancy.currentTenant();
  if (!t || t.legacy || !t.limits.maxLeads) return;
  const { Lead } = require("../models");
  const used = await Lead.estimatedDocumentCount();
  if (used + adding > t.limits.maxLeads) {
    throw limitError(`Your ${t.plan?.name || "current"} plan includes ${t.limits.maxLeads.toLocaleString()} leads. Upgrade your plan to add more.`, { limit: "maxLeads" });
  }
}

// API path prefix → feature. Requests to a feature the plan does not include are refused (403).
const FEATURE_ROUTES = [
  [/^\/whatsapp(\/|$)/, "whatsapp"],
  [/^\/whatsapp-connect(\/|$)/, "whatsapp"],
  [/^\/internal\/whatsapp(\/|$)/, "whatsapp"],
  [/^\/ctwa(\/|$)/, "metaAds"],
  [/^\/hr(\/|$)/, "hr"],
  [/^\/attendance(\/|$)/, "attendance"],
  [/^\/studio(\/|$)/, "studio"],
  [/^\/extensions(\/|$)/, "studio"],
];
function featureForPath(path) {
  for (const [re, f] of FEATURE_ROUTES) if (re.test(path)) return f;
  return null;
}

module.exports = { assertCanAddUser, assertCanAddLead, featureForPath, SEAT_ROLES, limitError };
