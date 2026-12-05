// Bulk WhatsApp campaigns.
//  • to NEW contacts (e.g. from an Excel sheet) — staged as TempLeads and promoted to real leads when they reply
//  • to EXISTING leads (selected in the Leads screen)
// Sending runs in the background in small batches (Meta rate limits); the UI polls the job.
const router = require("express").Router();
const crypto = require("crypto");
const { Lead, TempLead } = require("../models");
const { auth } = require("../middleware/auth");
const { normalizePhone, isValidPhone } = require("../services/phone");
const { buildLeadQuery } = require("../services/leadQuery");
const L = require("../services/leadService");
const wa = require("../integrations/whatsapp");

const jobs = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BATCH = 5, DELAY = 1500;

function paramsFor(raw, name) {
  return (Array.isArray(raw) ? raw : []).map((p) => String(p ?? "").replace(/\{\{\s*name\s*\}\}/gi, !name || name === "Unknown" ? "there" : name).trim());
}
const components = (params) => (params.length ? [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }] : []);

function startJob(total, worker) {
  const id = crypto.randomBytes(8).toString("hex");
  const job = { id, total, done: 0, success: 0, failed: 0, skipped: 0, errors: [], finished: false, startedAt: new Date() };
  Object.defineProperty(job, "tenantId", { value: require("../services/tenancy").currentTenant()?.id, enumerable: false }); // SaaS: job belongs to one workspace
  jobs.set(id, job);
  (async () => { try { await worker(job); } catch (e) { job.errors.push(e.message); } finally { job.finished = true; setTimeout(() => jobs.delete(id), 3600 * 1000); } })();
  return job;
}

router.get("/whatsapp/bulk/jobs/:id", auth, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.tenantId !== require("../services/tenancy").currentTenant()?.id) return res.status(404).json({ success: false, message: "Job not found (it may have expired)" });
  res.json({ success: true, job: { ...j, errors: j.errors.slice(0, 20) } });
});

// New contacts → TempLead
router.post("/whatsapp/bulk/contacts", auth, async (req, res) => {
  const { contacts, templateName, templateLanguage = "en", bodyParams = [], campaignName } = req.body || {};
  if (!wa.isConfigured()) return res.status(503).json({ success: false, message: "WhatsApp is not configured on the server" });
  if (!Array.isArray(contacts) || !contacts.length) return res.status(400).json({ success: false, message: "Upload at least one contact" });
  if (!templateName) return res.status(400).json({ success: false, message: "Choose an approved template" });
  if (!String(campaignName || "").trim()) return res.status(400).json({ success: false, message: "Give the campaign a name" });
  if (contacts.length > 2000) return res.status(400).json({ success: false, message: "Maximum 2000 contacts per campaign" });

  const seen = new Set(), list = [];
  for (const c of contacts) {
    const phone = normalizePhone(c.phone || c.userNumber);
    if (!isValidPhone(phone) || seen.has(phone)) continue;
    seen.add(phone); list.push({ phone, name: String(c.name || c.userName || "").trim() || "Unknown" });
  }
  const existing = new Set((await Lead.find({ phone: { $in: list.map((c) => c.phone) } }).select("phone").lean()).map((l) => l.phone));
  const targets = list.filter((c) => !existing.has(c.phone));
  const campaign = String(campaignName).trim();

  const job = startJob(targets.length, async (j) => {
    j.skipped = list.length - targets.length;
    for (let i = 0; i < targets.length; i += BATCH) {
      await Promise.allSettled(targets.slice(i, i + BATCH).map(async (c) => {
        try {
          await wa.sendTemplate(c.phone, templateName, templateLanguage, components(paramsFor(bodyParams, c.name)));
          await TempLead.findOneAndUpdate({ phone: c.phone }, { name: c.name, campaignName: campaign, message: `[template] ${templateName}`, sentAt: new Date(), status: "sent", error: "" }, { upsert: true });
          j.success++;
        } catch (e) {
          j.failed++; if (j.errors.length < 20) j.errors.push(`${c.phone}: ${e.message}`);
          await TempLead.findOneAndUpdate({ phone: c.phone }, { name: c.name, campaignName: campaign, sentAt: new Date(), status: "failed", error: e.message }, { upsert: true }).catch(() => {});
        } finally { j.done++; }
      }));
      if (i + BATCH < targets.length) await sleep(DELAY);
    }
  });
  res.json({ success: true, jobId: job.id, total: targets.length, skippedExisting: list.length - targets.length, invalid: contacts.length - list.length });
});

// Existing leads → template (or plain text inside the 24h window)
router.post("/whatsapp/bulk/leads", auth, async (req, res) => {
  const { leadIds = [], selectAll, filters, search, view, templateName, templateLanguage = "en", bodyParams = [], text, campaignName } = req.body || {};
  if (!wa.isConfigured()) return res.status(503).json({ success: false, message: "WhatsApp is not configured on the server" });
  if (!templateName && !String(text || "").trim()) return res.status(400).json({ success: false, message: "Choose a template or type a message" });
  const q = selectAll
    ? await buildLeadQuery({ filters, search, view, user: req.user })
    : { _id: { $in: leadIds }, ...(req.user.role === "admin" ? {} : { assignedTo: req.user.username }) };
  const leads = await Lead.find(q).limit(2000).select("name phone");
  if (!leads.length) return res.status(400).json({ success: false, message: "No leads selected" });
  const campaign = String(campaignName || "").trim();

  const job = startJob(leads.length, async (j) => {
    for (let i = 0; i < leads.length; i += BATCH) {
      await Promise.allSettled(leads.slice(i, i + BATCH).map(async (lead) => {
        try {
          if (templateName) await wa.sendTemplate(lead.phone, templateName, templateLanguage, components(paramsFor(bodyParams, lead.name)));
          else await wa.sendText(lead.phone, String(text).replace(/\{\{\s*name\s*\}\}/gi, lead.name === "Unknown" ? "there" : lead.name));
          const note = templateName ? `[template] ${templateName}` : String(text).slice(0, 300);
          await Lead.updateOne({ _id: lead._id }, { $push: { conversations: { botReply: note, direction: "out" } }, $set: { lastInteracted: new Date(), ...(campaign ? { campaign } : {}) } });
          await L.logActivity({ lead, user: req.user.username, type: "message", from: "out", note });
          j.success++;
        } catch (e) { j.failed++; if (j.errors.length < 20) j.errors.push(`${lead.phone}: ${e.code === 131047 ? "24h window closed — use a template" : e.message}`); }
        finally { j.done++; }
      }));
      if (i + BATCH < leads.length) await sleep(DELAY);
    }
  });
  res.json({ success: true, jobId: job.id, total: leads.length });
});

router.get("/whatsapp/bulk/campaigns", auth, async (req, res) => {
  const [temps, leads] = await Promise.all([
    TempLead.aggregate([{ $group: { _id: "$campaignName", pending: { $sum: 1 }, failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } }, lastSent: { $max: "$sentAt" } } }]),
    Lead.aggregate([{ $match: { campaign: { $ne: "" }, ...(req.user.role === "admin" ? {} : { assignedTo: req.user.username }) } }, { $group: { _id: "$campaign", leads: { $sum: 1 } } }]),
  ]);
  const map = new Map();
  for (const t of temps) map.set(t._id, { name: t._id, awaitingReply: t.pending, failed: t.failed, leads: 0, lastSent: t.lastSent });
  for (const l of leads) map.set(l._id, { ...(map.get(l._id) || { name: l._id, awaitingReply: 0, failed: 0 }), leads: l.leads });
  res.json({ success: true, campaigns: [...map.values()].sort((a, b) => String(b.lastSent || "").localeCompare(String(a.lastSent || ""))) });
});

router.get("/whatsapp/bulk/pending", auth, async (req, res) => {
  const q = req.query.campaign ? { campaignName: String(req.query.campaign) } : {};
  res.json({ success: true, contacts: await TempLead.find(q).sort({ sentAt: -1 }).limit(500).lean() });
});

module.exports = router;
