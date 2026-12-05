// Picks the workspace (tenant) for every request and runs the rest of the request inside its context.
//
//   1. /t/<slug>/…     public URLs of a workspace (webhooks, lead API, attendance links). The prefix is removed
//                      before routing, so the existing routes answer unchanged.
//   2. Bearer token    a signed-in user's token carries its workspace id ("tid").
//   3. otherwise       the main workspace when this server was a CRM before SaaS mode (its old links keep working);
//                      on a pure SaaS install there is none and the request must sign in first.
// The shared endpoints on the platform domain (webhooks, lead API) are routed earlier, in routes/sharedWebhooks.js.
//
// Suspended workspaces, expired trials and features outside the plan are refused here, before any CRM route runs.
const jwt = require("jsonwebtoken");
const env = require("../config/env");
const tenancy = require("../services/tenancy");
const plans = require("../services/plans");

const SKIP = /^\/(health|setup|platform|saas)(\/|$)/;
// Answer without a workspace (the handler picks or does not need one).
const NO_WORKSPACE_OK = /^\/(login|public\/brand)$/;
// Allowed while a trial has expired, so the app can still load and explain what happened.
const EXPIRED_ALLOW = /^\/(me|settings|users|change-password|public\/brand)(\/|$)/;

const bearer = (req) => {
  const h = req.headers.authorization || "";
  return h.startsWith("Bearer ") ? h.slice(7) : typeof req.query?.token === "string" ? req.query.token : "";
};

const lastSeen = new Map(); // tenantId -> ms, throttles the "last active" write
function touch(t) {
  const now = Date.now();
  if (now - (lastSeen.get(t.id) || 0) < 5 * 60 * 1000) return;
  lastSeen.set(t.id, now);
  require("../models/platform").Tenant().updateOne({ _id: t.id }, { $set: { lastActiveAt: new Date() } }).catch(() => {});
}

async function tenantContext(req, res, next) {
  if (!tenancy.isReady() || SKIP.test(req.path)) return next();
  try {
    let tenant = null;
    req.tenantVia = "default";
    const m = /^\/t\/([a-z0-9][a-z0-9-]{0,62})(\/.*)?$/i.exec(req.path);
    if (m) {
      tenant = await tenancy.getTenant({ slug: m[1].toLowerCase() });
      if (!tenant) return res.status(404).json({ success: false, message: "Workspace not found" });
      const q = req.url.indexOf("?");
      req.url = (m[2] || "/") + (q >= 0 ? req.url.slice(q) : "");
      req.tenantVia = "path";
    }

    const token = bearer(req);
    let authed = false;
    if (token && !tenant) {
      let p = null;
      try { p = jwt.verify(token, env.jwtSecret); } catch { /* the route's own auth answers 401 */ }
      if (p && p.scope !== "platform") {
        tenant = p.tid ? await tenancy.getTenant({ id: p.tid }) : tenancy.legacyTenant();
        if (!tenant) return res.status(401).json({ success: false, message: "This workspace no longer exists." });
        authed = true;
        req.tenantVia = "token";
      }
    }
    if (!tenant && NO_WORKSPACE_OK.test(req.path)) return next(); // platform-level: sign-in, login-page branding
    if (!tenant) tenant = tenancy.legacyTenant();
    if (!tenant) return res.status(401).json({ success: false, message: "Sign in to your workspace first." });
    req.tenant = tenant;

    if (tenant.status !== "active") {
      return res.status(403).json({ success: false, workspaceSuspended: true, message: "This workspace has been suspended. Please contact support." });
    }
    if (tenant.access.status === "expired" && !(authed && EXPIRED_ALLOW.test(req.path)) && req.path !== "/login") {
      return res.status(402).json({ success: false, billingRequired: true, message: "Your free trial has ended. Choose a plan to keep using the CRM." });
    }
    const feat = plans.featureForPath(req.path);
    if (feat && !tenant.features[feat]) {
      return res.status(403).json({ success: false, upgradeRequired: true, feature: feat, message: "This feature is not included in your plan. Upgrade to use it." });
    }
    if (authed) touch(tenant);

    await tenancy.runAs(tenant, () => next());
  } catch (e) { next(e); }
}

module.exports = { tenantContext };
