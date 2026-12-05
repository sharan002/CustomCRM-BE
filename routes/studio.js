// AI Studio — custom pages for one workspace, written by Claude (Claude Agent SDK) in that workspace's own sandbox.
//
// Two routers:
//
//   router (workspace admins; plan feature "studio"; mounted after the workspace middleware)
//     GET  /studio                     status, recent requests, the published release
//     GET  /studio/jobs/:id            one request with its build log
//     POST /studio/jobs                { request, baseJobId? }  queue a new request (one at a time per workspace)
//     POST /studio/jobs/:id/cancel
//     POST /studio/jobs/:id/publish    show this build's pages to the workspace (also used to roll back)
//     POST /studio/unpublish           hide all Studio pages
//
//   internal (the Studio worker only; header x-studio-secret = STUDIO_WORKER_SECRET; mounted BEFORE the workspace
//   middleware — the worker is not a workspace user and never gets a workspace token)
//     POST /internal/studio/claim               → the oldest queued request + a read-only summary of that workspace
//     POST /internal/studio/jobs/:id/progress   { lines: [] }          → { cancel }
//     POST /internal/studio/jobs/:id/finish     { ok, summary, pages, files, commit, costUsd, turns, error }
//
// Isolation: every workspace route filters jobs by the signed-in workspace (req.tenant.id). The worker builds each job in
// /srv/crm-studio/tenants/<tenantId>/ inside its own container (see studio/README.md); the built pages run in a sandboxed
// iframe on a separate origin and reach the CRM only through the bridge in the front-end (components/ExtensionFrame.tsx).
const express = require("express");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { auth, requireAdmin } = require("../middleware/auth");
const tenancy = require("../services/tenancy");
const S = require("../services/settings");
const NAV = require("../config/navigation");

const router = express.Router();
const internal = express.Router();

const P = () => require("../models/platform");
const Job = () => P().StudioJob();
const bad = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!e.status) console.error("studio route:", e);
  res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Something went wrong. Please try again." });
});
const validId = (id) => mongoose.isValidObjectId(id) && /^[a-f0-9]{24}$/i.test(String(id));
const clip = (v, n) => String(v ?? "").trim().slice(0, n);

const cfg = () => ({
  secret: process.env.STUDIO_WORKER_SECRET || "",
  publicUrl: String(process.env.STUDIO_PUBLIC_URL || "").replace(/\/+$/, ""),
  dailyLimit: Math.max(1, Number(process.env.STUDIO_DAILY_LIMIT) || 10),
  staleMinutes: Math.max(5, Number(process.env.STUDIO_STALE_MINUTES) || 20),
});
// The Studio is usable when a worker can authenticate and the built pages have somewhere to be served from.
const configured = () => cfg().secret.length >= 32 && /^https?:\/\//.test(cfg().publicUrl);

const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const cleanPages = (pages) => (Array.isArray(pages) ? pages : [])
  .filter((p) => p && PAGE_ID.test(String(p.id || "")))
  .slice(0, 10)
  .map((p) => ({ id: String(p.id), title: clip(p.title, 40) || String(p.id), icon: NAV.MODULE_ICONS.includes(p.icon) ? p.icon : NAV.DEFAULT_MODULE_ICON }));

const summaryOf = (j) => ({
  id: String(j._id), request: j.request, requestedBy: j.requestedBy, status: j.status, summary: j.summary, pages: j.pages || [],
  files: j.files || [], costUsd: j.costUsd || 0, error: j.error || "", baseJobId: j.baseJobId ? String(j.baseJobId) : null,
  createdAt: j.createdAt, claimedAt: j.claimedAt, finishedAt: j.finishedAt,
});

// Running jobs whose worker stopped reporting are marked failed, so a workspace is never stuck.
async function failStale() {
  const cutoff = new Date(Date.now() - cfg().staleMinutes * 60 * 1000);
  await Job().updateMany({ status: "running", heartbeatAt: { $lt: cutoff } },
    { $set: { status: "failed", error: "The build worker stopped responding. Please try again.", finishedAt: new Date() } });
}

function audit(req, action, details) {
  P().audit(req.user?.username || "system", action, { tenant: req.tenant, details }).catch(() => {});
}

// ── Workspace admins ────────────────────────────────────────────────────────
const admin = [auth, requireAdmin];
const tenantId = (req) => req.tenant.id;

router.get("/studio", ...admin, wrap(async (req, res) => {
  await failStale();
  const s = await S.getSettings({ fresh: true });
  const jobs = await Job().find({ tenantId: tenantId(req) }).sort({ createdAt: -1 }).limit(30).select("-log").lean();
  res.json({
    success: true, configured: configured(), publicUrl: cfg().publicUrl, dailyLimit: cfg().dailyLimit,
    published: { jobId: s.extensions?.jobId || "", pages: s.extensions?.pages || [] },
    jobs: jobs.map(summaryOf),
  });
}));

router.get("/studio/jobs/:id", ...admin, wrap(async (req, res) => {
  if (!validId(req.params.id)) throw bad(404, "Request not found.");
  const j = await Job().findOne({ _id: req.params.id, tenantId: tenantId(req) }).lean();
  if (!j) throw bad(404, "Request not found.");
  res.json({ success: true, job: { ...summaryOf(j), log: (j.log || []).slice(-300) } });
}));

router.post("/studio/jobs", ...admin, wrap(async (req, res) => {
  if (!configured()) throw bad(503, "AI Studio is not set up on this server yet. Ask the platform owner to start the Studio worker.");
  const request = clip(req.body?.request, 4000);
  if (request.length < 15) throw bad(400, "Describe the page you want in a sentence or two.");
  await failStale();
  const tid = tenantId(req);
  if (await Job().exists({ tenantId: tid, status: { $in: ["queued", "running"] } })) throw bad(409, "A request is already being built. Wait for it to finish (or cancel it) first.");
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  if ((await Job().countDocuments({ tenantId: tid, createdAt: { $gte: since }, status: { $ne: "cancelled" } })) >= cfg().dailyLimit) {
    throw bad(429, `You can send ${cfg().dailyLimit} Studio requests per day. Try again tomorrow.`);
  }
  // Start from the chosen build, else the latest successful one (else the starter template).
  let base = null;
  if (req.body?.baseJobId) {
    if (!validId(req.body.baseJobId)) throw bad(400, "Unknown starting point.");
    base = await Job().findOne({ _id: req.body.baseJobId, tenantId: tid, status: "built" }).select("_id").lean();
    if (!base) throw bad(400, "That build cannot be used as a starting point.");
  } else {
    base = await Job().findOne({ tenantId: tid, status: "built" }).sort({ createdAt: -1 }).select("_id").lean();
  }
  const j = await Job().create({ tenantId: tid, tenantSlug: req.tenant.slug, requestedBy: req.user.username, request, baseJobId: base?._id || null, log: [{ at: new Date(), text: "Queued" }] });
  audit(req, "studio.request", { job: String(j._id) });
  res.status(201).json({ success: true, job: summaryOf(j.toObject()) });
}));

router.post("/studio/jobs/:id/cancel", ...admin, wrap(async (req, res) => {
  if (!validId(req.params.id)) throw bad(404, "Request not found.");
  const j = await Job().findOneAndUpdate({ _id: req.params.id, tenantId: tenantId(req), status: { $in: ["queued", "running"] } },
    { $set: { status: "cancelled", finishedAt: new Date() }, $push: { log: { at: new Date(), text: `Cancelled by ${req.user.username}` } } }, { new: true }).lean();
  if (!j) throw bad(409, "Only a queued or running request can be cancelled.");
  res.json({ success: true, job: summaryOf(j) });
}));

router.post("/studio/jobs/:id/publish", ...admin, wrap(async (req, res) => {
  if (!validId(req.params.id)) throw bad(404, "Request not found.");
  const j = await Job().findOne({ _id: req.params.id, tenantId: tenantId(req), status: "built" }).lean();
  if (!j) throw bad(409, "Only a successful build can be published.");
  if (!(j.pages || []).length) throw bad(409, "This build has no pages to show.");
  const s = await S.saveSettings({ extensions: { jobId: String(j._id), pages: cleanPages(j.pages) } }, req.user.username);
  audit(req, "studio.publish", { job: String(j._id) });
  res.json({ success: true, settings: S.publicView(s) });
}));

router.post("/studio/unpublish", ...admin, wrap(async (req, res) => {
  const s = await S.saveSettings({ extensions: { jobId: "", pages: [] } }, req.user.username);
  audit(req, "studio.unpublish", null);
  res.json({ success: true, settings: S.publicView(s) });
}));

// ── The Studio worker ───────────────────────────────────────────────────────
const safeEqual = (a, b) => { const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || "")); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function workerAuth(req, res, next) {
  if (!configured() || !tenancy.isReady()) return res.status(503).json({ success: false, message: "Studio not configured" });
  if (!safeEqual(req.headers["x-studio-secret"], cfg().secret)) return res.status(401).json({ success: false, message: "Unauthorized" });
  next();
}

// What the agent may know about the workspace it builds for: names and the shape of its data. Never records or keys.
async function workspaceBrief(tenant) {
  return tenancy.runAs(tenant, async () => {
    const s = await S.getSettings({ fresh: true });
    return {
      name: s.brand.name, industry: s.brand.industry, currency: s.brand.currency, currencySymbol: s.brand.currencySymbol,
      labels: s.labels,
      stages: s.stages.map(({ key, label, type }) => ({ key, label, type })),
      leadFields: s.customFields.map(({ key, label, type, options }) => ({ key, label, type, options })),
      modules: (s.modules || []).map((m) => ({ key: m.key, label: m.label, singular: m.singular, roles: m.roles, fields: m.fields.map(({ key, label, type, options, required }) => ({ key, label, type, options, required })) })),
      roles: ["admin", "user", "hr"],
    };
  });
}

internal.post("/internal/studio/claim", workerAuth, wrap(async (req, res) => {
  await failStale();
  const workerId = clip(req.body?.workerId, 80);
  for (let i = 0; i < 5; i++) {
    const now = new Date();
    const j = await Job().findOneAndUpdate({ status: "queued" }, { $set: { status: "running", workerId, claimedAt: now, heartbeatAt: now }, $push: { log: { at: now, text: "Started" } } },
      { sort: { createdAt: 1 }, new: true }).lean();
    if (!j) return res.json({ success: true, job: null });
    const tenant = await tenancy.getTenant({ id: String(j.tenantId) });
    if (!tenant || tenant.status !== "active" || !tenant.features.studio) {
      await Job().updateOne({ _id: j._id }, { $set: { status: "failed", error: "This workspace cannot use AI Studio any more.", finishedAt: new Date() } });
      continue;
    }
    const base = j.baseJobId ? await Job().findOne({ _id: j.baseJobId, tenantId: j.tenantId, status: "built" }).select("commit").lean() : null;
    return res.json({ success: true, job: {
      id: String(j._id), tenantId: String(j.tenantId), request: j.request,
      baseCommit: base?.commit || "", workspace: await workspaceBrief(tenant),
    } });
  }
  res.json({ success: true, job: null });
}));

internal.post("/internal/studio/jobs/:id/progress", workerAuth, wrap(async (req, res) => {
  if (!validId(req.params.id)) throw bad(404, "Not found");
  const lines = (Array.isArray(req.body?.lines) ? req.body.lines : []).slice(0, 50).map((t) => ({ at: new Date(), text: clip(t, 500) })).filter((l) => l.text);
  const j = await Job().findOneAndUpdate({ _id: req.params.id }, { $set: { heartbeatAt: new Date() }, ...(lines.length ? { $push: { log: { $each: lines, $slice: -300 } } } : {}) },
    { new: true, projection: { status: 1 } }).lean();
  if (!j) throw bad(404, "Not found");
  res.json({ success: true, cancel: j.status !== "running" });
}));

internal.post("/internal/studio/jobs/:id/finish", workerAuth, wrap(async (req, res) => {
  if (!validId(req.params.id)) throw bad(404, "Not found");
  const b = req.body || {};
  const ok = b.ok === true;
  const set = {
    status: ok ? "built" : "failed", finishedAt: new Date(), heartbeatAt: new Date(),
    summary: clip(b.summary, 3000), error: ok ? "" : clip(b.error, 2000) || "The build failed.",
    costUsd: Math.max(0, Number(b.costUsd) || 0), turns: Math.max(0, Number(b.turns) || 0),
  };
  if (ok) {
    set.pages = cleanPages(b.pages);
    set.files = (Array.isArray(b.files) ? b.files : []).slice(0, 300).map((f) => clip(f, 200));
    set.commit = /^[a-f0-9]{7,64}$/.test(String(b.commit || "")) ? String(b.commit) : "";
    if (!set.pages.length) Object.assign(set, { status: "failed", error: "The build produced no pages." });
  }
  // a request cancelled while it was running stays cancelled
  const j = await Job().findOneAndUpdate({ _id: req.params.id, status: "running" }, { $set: set, $push: { log: { at: new Date(), text: set.status === "built" ? "Build ready" : `Failed: ${set.error}` } } }, { new: true }).lean();
  res.json({ success: true, status: j ? j.status : "cancelled" });
}));

module.exports = { router, internal, configured };
