// AI customization endpoints (admin only). Mounted after the workspace middleware, so every request runs inside the
// signed-in admin's own workspace and can only read / change that workspace's configuration.
//
//   GET  /onboarding                          setup questions + whether this workspace still has to answer them
//   POST /onboarding/preview                  answers → industry template (+ AI tailoring) → preview, nothing saved yet
//   POST /onboarding/apply                    apply that preview, mark onboarding complete
//   POST /onboarding/skip                     keep the standard setup
//
//   POST /ai/customize/chat                   talk to the setup assistant; it may return proposals (not applied)
//   POST /ai/customize/proposals/:id/apply    apply a proposal  { confirmRemovals?: boolean }
//   POST /ai/customize/proposals/:id/discard
//   GET  /ai/customize/history                recent AI changes (for Undo)
//   POST /ai/customize/undo                   restore the values from before the most recent AI change
const router = require("express").Router();
const { auth, requireAdmin, rateLimit } = require("../middleware/auth");
const S = require("../services/settings");
const C = require("../services/aiCustomize");
const ai = require("../services/ai");
const { analyzeWebsite } = require("../services/websiteAnalyzer");

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!e.status) console.error("AI customize:", e); // errors with a status were expected (and AI failures are logged where they happen)
  const extra = {};
  for (const k of ["needsConfirmation", "stagesInUse", "stale"]) if (e[k] !== undefined) extra[k] = e[k];
  res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Something went wrong. Please try again.", ...extra });
});
// AI calls cost money: at most 30 per hour per admin in each workspace.
const aiLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, key: (req) => `ai-customize:${req.tenant?.id || "main"}:${req.user.id}` });
const admin = [auth, requireAdmin];
const clip = (v, n) => String(v ?? "").slice(0, n);

// ── Onboarding ──
router.get("/onboarding", ...admin, wrap(async (req, res) => {
  const s = await S.getSettings({ fresh: true });
  res.json({ success: true, ...C.questionnaire(), completed: s.onboarding?.completed !== false, aiAvailable: ai.isConfigured(),
    answers: s.onboarding?.answers || null, company: s.brand.name, currency: s.brand.currency, website: s.brand?.website || "" });
}));

router.post("/onboarding/preview", ...admin, aiLimit, wrap(async (req, res) => {
  res.json({ success: true, ...(await C.previewOnboarding(req.body?.answers || {}, req.user.username)) });
}));

router.post("/onboarding/apply", ...admin, wrap(async (req, res) => {
  const settings = await C.applyOnboarding(req.body?.proposalId, req.user.username);
  res.json({ success: true, settings: S.publicView(settings) });
}));

router.post("/onboarding/skip", ...admin, wrap(async (req, res) => {
  const settings = await C.skipOnboarding(req.user.username);
  res.json({ success: true, settings: S.publicView(settings) });
}));

router.post("/onboarding/analyze-website", ...admin, aiLimit, wrap(async (req, res) => {
  const s = await S.getSettings({ fresh: true });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const saved = s.onboarding?.answers && typeof s.onboarding.answers === "object" ? s.onboarding.answers : {};
  const pick = (v, fb, max = 600) => {
    const primary = clip(v, max).trim();
    return primary || clip(fb, max).trim();
  };
  const url = clip(body.url || s.brand?.website || "", 200).trim();
  const context = {
    companyName: pick(body.companyName, s.brand?.name, 120),
    industry: pick(body.industry, saved.industry || s.brand?.industry, 120),
    businessType: pick(body.businessType, saved.businessType, 20),
    services: pick(body.services, "", 600),
    products: pick(body.products, "", 600),
    aboutCompany: pick(body.aboutCompany, saved.industryOther, 600),
    offering: pick(body.offering, saved.offering, 600),
  };
  const suggestions = await analyzeWebsite(url, context);
  res.json({ success: true, suggestions });
}));

// ── Assistant ──
router.post("/ai/customize/chat", ...admin, aiLimit, wrap(async (req, res) => {
  const message = clip(req.body?.message, 2000).trim();
  if (!message) return res.status(400).json({ success: false, message: "Type what you would like to change." });
  const history = (Array.isArray(req.body?.history) ? req.body.history : [])
    .filter((m) => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string" && m.content.trim())
    .slice(-12)
    .map((m) => ({ role: m.role, content: clip(m.content, 2000) }));
  res.json({ success: true, ...(await C.runAssistant({ message, history, user: req.user.username })) });
}));

router.post("/ai/customize/proposals/:id/apply", ...admin, wrap(async (req, res) => {
  const { settings, changes } = await C.applyProposal(req.params.id, req.user.username, { confirmRemovals: req.body?.confirmRemovals === true });
  res.json({ success: true, settings: S.publicView(settings), changes });
}));

router.post("/ai/customize/proposals/:id/discard", ...admin, wrap(async (req, res) => {
  await C.discardProposal(req.params.id);
  res.json({ success: true });
}));

router.get("/ai/customize/history", ...admin, wrap(async (req, res) => {
  res.json({ success: true, history: await C.history(), aiAvailable: ai.isConfigured() });
}));

router.post("/ai/customize/undo", ...admin, wrap(async (req, res) => {
  const { settings, undone } = await C.undoLast(req.user.username);
  res.json({ success: true, settings: S.publicView(settings), undone });
}));

module.exports = router;
