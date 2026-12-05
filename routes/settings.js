const router = require("express").Router();
const { Lead } = require("../models");
const { auth, requireAdmin } = require("../middleware/auth");
const S = require("../services/settings");
const { PROMPT_DEFS } = require("../config/defaults");

// Everyone logged in needs the workspace config (labels, stages, custom fields…).
router.get("/settings", auth, async (req, res) => res.json({ success: true, settings: S.publicView(await S.getSettings({ fresh: true })) }));

// Admin: full settings (includes prompts).
router.get("/settings/full", auth, requireAdmin, async (req, res) => res.json({ success: true, settings: await S.getSettings({ fresh: true }) }));

router.put("/settings", auth, requireAdmin, async (req, res) => {
  try {
    const patch = S.sanitizePatch(req.body || {});
    // Safety: if a stage is removed, its leads must be moved first (so no lead is orphaned).
    if (patch.stages) {
      const current = await S.getSettings({ fresh: true });
      const keep = new Set(patch.stages.map((s) => s.key));
      const removed = current.stages.filter((s) => !keep.has(s.key)).map((s) => s.key);
      if (removed.length) {
        const used = await Lead.aggregate([{ $match: { pipeline: { $in: removed } } }, { $group: { _id: "$pipeline", n: { $sum: 1 } } }]);
        if (used.length) return res.status(409).json({ success: false, message: `Move the leads out of these stages before removing them: ${used.map((u) => `${u._id} (${u.n})`).join(", ")}`, stagesInUse: used });
      }
    }
    const next = await S.saveSettings(patch, req.user.username);
    res.json({ success: true, settings: S.publicView(next) });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
});

// Move every lead from one stage to another (used before deleting a stage).
router.post("/settings/stages/move-leads", auth, requireAdmin, async (req, res) => {
  const { from, to } = req.body || {};
  const s = await S.getSettings({ fresh: true });
  if (!S.findStage(s, from) || !S.findStage(s, to)) return res.status(400).json({ success: false, message: "Unknown stage" });
  const r = await Lead.updateMany({ pipeline: S.findStage(s, from).key }, { $set: { pipeline: S.findStage(s, to).key, pipelineChangedAt: new Date() } });
  res.json({ success: true, moved: r.modifiedCount });
});

// ── AI prompts (edited in-place from each AI screen) ──
router.get("/settings/prompts", auth, async (req, res) => {
  const catalog = await S.promptCatalog();
  const keys = req.query.keys ? String(req.query.keys).split(",") : null;
  res.json({ success: true, prompts: keys ? catalog.filter((p) => keys.includes(p.key)) : catalog });
});

router.put("/settings/prompts/:key", auth, requireAdmin, async (req, res) => {
  const { key } = req.params;
  if (!PROMPT_DEFS[key]) return res.status(404).json({ success: false, message: "Unknown prompt" });
  const text = String(req.body.text || "");
  if (text.trim().length < 20) return res.status(400).json({ success: false, message: "Prompt is too short" });
  await S.saveSettings({ ai: { prompts: { [key]: text } } }, req.user.username);
  res.json({ success: true, prompt: (await S.promptCatalog()).find((p) => p.key === key) });
});

router.post("/settings/prompts/:key/reset", auth, requireAdmin, async (req, res) => {
  const { key } = req.params;
  if (!PROMPT_DEFS[key]) return res.status(404).json({ success: false, message: "Unknown prompt" });
  await S.saveSettings({ ai: { prompts: { [key]: PROMPT_DEFS[key].text } } }, req.user.username);
  res.json({ success: true, prompt: (await S.promptCatalog()).find((p) => p.key === key) });
});

// Which optional integrations are configured (drives the Connected Apps UI hints). No secrets.
router.get("/settings/integrations", auth, requireAdmin, (req, res) => {
  const e = require("../config/tenantEnv"); // this workspace's connector values (SaaS)
  res.json({ success: true, integrations: {
    ai: !!e.OPENAI_API_KEY,
    whatsapp: !!(e.WHATSAPP_TOKEN && e.WA_PHONE_NUMBER_ID),
    whatsappTemplates: !!(e.WHATSAPP_TOKEN && e.WABA_ID),
    metaLeadAds: !!(e.META_PAGE_ACCESS_TOKEN),
    metaAds: !!(e.META_ADS_ACCESS_TOKEN && e.META_AD_ACCOUNT_ID),
    metaCapi: !!(e.META_CAPI_DATASET_ID && e.META_CAPI_ACCESS_TOKEN),
    s3: /^(1|true)$/i.test(e.USE_S3 || "") && !!e.S3_BUCKET,
    publicLeadApi: !!e.LEAD_API_KEY,
  }, webhookUrl: `${require("../services/tenancy").platform().publicUrl}/webhooks/meta` }); // the shared webhook address
});

module.exports = router;
