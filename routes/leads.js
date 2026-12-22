const router = require("express").Router();
const mongoose = require("mongoose");
const { Lead, User, Activity, SavedView, LeadGroup } = require("../models");
const { auth, requireAdmin } = require("../middleware/auth");
const S = require("../services/settings");
const L = require("../services/leadService");
const { buildLeadQuery, buildSort } = require("../services/leadQuery");
const { normalizePhone } = require("../services/phone");
const wa = require("../integrations/whatsapp");
const ai = require("../services/ai");

const isId = (id) => mongoose.isValidObjectId(id);
const fail = (res, e) => {
  if (e instanceof L.LeadError) return res.status(e.status).json({ success: false, message: e.message, code: e.code, existingId: e.existing?._id });
  console.error(e);
  return res.status(500).json({ success: false, message: e.message || "Server error" });
};

// Loads a lead and enforces rep-scoping (reps can only touch their own leads).
async function loadLead(req, res) {
  if (!isId(req.params.id)) { res.status(400).json({ success: false, message: "Invalid lead id" }); return null; }
  const lead = await Lead.findById(req.params.id);
  if (!lead) { res.status(404).json({ success: false, message: "Lead not found" }); return null; }
  if (req.user.role !== "admin" && lead.assignedTo !== req.user.username) { res.status(403).json({ success: false, message: "This lead is not assigned to you" }); return null; }
  return lead;
}

// ── List / search / filter ───────────────────────────────────────────────────
router.post("/leads/query", auth, async (req, res) => {
  try {
    const { view = "all", search = "", filters = {}, sort, page = 1, limit = 25, includeStats = true } = req.body || {};
    const settings = await S.getSettings();
    const q = await buildLeadQuery({ filters, search, view, user: req.user, settings });
    const lim = Math.min(Math.max(Number(limit) || 25, 1), 200);
    const pg = Math.max(Number(page) || 1, 1);

    const proj = "-conversations -aiSummary -metaEvents -ctwa";
    const [leads, total] = await Promise.all([
      Lead.find(q).select(proj).sort(buildSort(sort)).skip((pg - 1) * lim).limit(lim).lean(),
      Lead.countDocuments(q),
    ]);
    // Trim remark arrays to the latest 3 for list payloads; detail endpoint returns all.
    for (const l of leads) { l.remarkCount = (l.remarks || []).length; l.remarks = (l.remarks || []).slice(-3); }

    let stats = null;
    if (includeStats) {
      // Stats ignore the stage/temperature quick filters so the chips always show the full picture of the current search.
      const { stages, stageTypes, temperatures, ...rest } = filters || {};
      const baseQ = await buildLeadQuery({ filters: rest, search, view: view?.startsWith?.("stage:") ? "all" : view, user: req.user, settings });
      const { dateString, dayBounds } = require("../services/time");
      const today = dateString();
      const { start: todayStart, end: todayEnd } = dayBounds(today);
      const wonKeys = S.stageKeysOfType(settings, "won");
      const [r] = await Lead.aggregate([
        { $match: baseQ },
        { $facet: {
          total: [{ $count: "n" }],
          byStage: [{ $group: { _id: "$pipeline", n: { $sum: 1 } } }],
          byTemperature: [{ $group: { _id: "$temperature", n: { $sum: 1 } } }],
          overdue: [{ $match: { reminder: { $lt: new Date(), $ne: null } } }, { $count: "n" }],
          dueToday: [{ $match: { reminder: { $gte: todayStart, $lte: todayEnd } } }, { $count: "n" }],
          upcoming: [{ $match: { reminder: { $gt: todayEnd } } }, { $count: "n" }],
          noRemarks: [{ $match: { remarks: { $size: 0 } } }, { $count: "n" }],
          responded: [{ $match: { "remarks.0": { $exists: true } } }, { $count: "n" }],
          qualified: [{ $match: { pipeline: { $in: wonKeys } } }, { $count: "n" }],
        } },
      ]);
      stats = {
        total: r?.total?.[0]?.n || 0,
        byStage: Object.fromEntries((r?.byStage || []).map((x) => [x._id, x.n])),
        byTemperature: Object.fromEntries((r?.byTemperature || []).map((x) => [x._id || "", x.n])),
        overdueReminders: r?.overdue?.[0]?.n || 0,
        dueToday: r?.dueToday?.[0]?.n || 0,
        upcoming: r?.upcoming?.[0]?.n || 0,
        noRemarks: r?.noRemarks?.[0]?.n || 0,
        responded: r?.responded?.[0]?.n || 0,
        qualified: r?.qualified?.[0]?.n || 0,
      };
    }
    res.json({ success: true, leads, total, page: pg, pages: Math.max(1, Math.ceil(total / lim)), limit: lim, stats });
  } catch (e) { fail(res, e); }
});

// Distinct values for filter dropdowns (sources/products come from settings + whatever exists in data).
router.get("/leads/options/values", auth, async (req, res) => {
  const scope = req.user.role === "admin" ? {} : { assignedTo: req.user.username };
  const [cities, campaigns, tags, sources, products] = await Promise.all([
    Lead.distinct("city", scope), Lead.distinct("campaign", scope), Lead.distinct("tags", scope), Lead.distinct("source", scope), Lead.distinct("product", scope),
  ]);
  const s = await S.getSettings();
  const clean = (a) => [...new Set(a.filter(Boolean))].sort((x, y) => String(x).localeCompare(String(y)));
  res.json({ success: true, cities: clean(cities), campaigns: clean(campaigns), tags: clean(tags), sources: clean([...s.sources, ...sources]), products: clean([...s.products, ...products]) });
});

// ── Saved views (custom filters) ─────────────────────────────────────────────
router.get("/views", auth, async (req, res) => {
  const views = await SavedView.find({ $or: [{ owner: req.user.username }, { shared: true }] }).sort({ name: 1 }).lean();
  res.json({ success: true, views });
});
router.post("/views", auth, async (req, res) => {
  const { name, filters, sort, columns, shared } = req.body || {};
  if (!String(name || "").trim()) return res.status(400).json({ success: false, message: "Give the view a name" });
  const view = await SavedView.create({ name: String(name).trim(), owner: req.user.username, filters: filters || {}, sort: sort || null, columns: columns || [], shared: req.user.role === "admin" && !!shared });
  res.status(201).json({ success: true, view });
});
router.put("/views/:id", auth, async (req, res) => {
  const v = await SavedView.findById(req.params.id);
  if (!v) return res.status(404).json({ success: false, message: "Not found" });
  if (v.owner !== req.user.username && req.user.role !== "admin") return res.status(403).json({ success: false, message: "Not yours" });
  const { name, filters, sort, columns, shared } = req.body || {};
  if (name !== undefined) v.name = String(name).trim() || v.name;
  if (filters !== undefined) v.filters = filters;
  if (sort !== undefined) v.sort = sort;
  if (columns !== undefined) v.columns = columns;
  if (shared !== undefined && req.user.role === "admin") v.shared = !!shared;
  await v.save();
  res.json({ success: true, view: v });
});
router.delete("/views/:id", auth, async (req, res) => {
  const v = await SavedView.findById(req.params.id);
  if (!v) return res.status(404).json({ success: false, message: "Not found" });
  if (v.owner !== req.user.username && req.user.role !== "admin") return res.status(403).json({ success: false, message: "Not yours" });
  await v.deleteOne();
  res.json({ success: true });
});

// ── CRUD ────────────────────────────────────────────────────────────────────
router.get("/leads/:id", auth, async (req, res) => {
  const lead = await loadLead(req, res);
  if (lead) res.json({ success: true, lead });
});

router.post("/leads", auth, async (req, res) => {
  try {
    const body = { ...req.body };
    if (req.user.role !== "admin") body.assignedTo = req.user.username; // reps own what they create
    const lead = await L.createLead(body, { by: req.user.username, autoAssign: req.user.role === "admin" });
    res.status(201).json({ success: true, lead });
  } catch (e) { fail(res, e); }
});

const EDITABLE = ["name", "email", "company", "designation", "city", "location", "source", "product", "campaign"];
router.put("/leads/:id", auth, async (req, res) => {
  try {
    const lead = await loadLead(req, res); if (!lead) return;
    const s = await S.getSettings();
    const b = req.body || {};
    const changed = [];
    for (const k of EDITABLE) if (b[k] !== undefined && String(b[k]) !== String(lead[k] ?? "")) { changed.push(k); lead[k] = typeof b[k] === "string" ? b[k].trim() : b[k]; }
    if (b.phone !== undefined) {
      const p = normalizePhone(b.phone);
      if (p && p !== lead.phone) {
        if (await Lead.exists({ phone: p, _id: { $ne: lead._id } })) return res.status(409).json({ success: false, message: "Another lead already uses this phone number" });
        lead.phone = p; changed.push("phone");
      }
    }
    if (Array.isArray(b.tags)) { lead.tags = [...new Set(b.tags.map((t) => String(t).trim()).filter(Boolean))]; changed.push("tags"); }
    if (b.customFields && typeof b.customFields === "object") {
      const cf = L.sanitizeCustomFields(s, b.customFields);
      lead.customFields = { ...(lead.customFields || {}), ...cf };
      lead.markModified("customFields");
      changed.push("customFields");
    }
    if (b.reminder !== undefined) {
      lead.reminder = b.reminder ? new Date(b.reminder) : null;
      if (b.reminderNote !== undefined) lead.reminderNote = String(b.reminderNote || "");
      await L.logActivity({ lead, user: req.user.username, type: "reminder", to: lead.reminder ? lead.reminder.toISOString() : "cleared", note: lead.reminderNote });
    }
    lead.lastActivityAt = new Date();
    await lead.save();
    if (changed.length) await L.logActivity({ lead, user: req.user.username, type: "field_update", note: changed.join(", ") });
    if (b.pipeline !== undefined && b.pipeline !== lead.pipeline) await L.changeStage(lead, b.pipeline, req.user.username, { lostReason: b.lostReason });
    if (b.assignedTo !== undefined && req.user.role === "admin" && b.assignedTo !== lead.assignedTo) await L.assignLead(lead, b.assignedTo, req.user.username);
    res.json({ success: true, lead: await Lead.findById(lead._id) });
  } catch (e) { fail(res, e); }
});

router.delete("/leads/:id", auth, requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid id" });
  const lead = await Lead.findByIdAndDelete(req.params.id);
  if (!lead) return res.status(404).json({ success: false, message: "Lead not found" });
  await LeadGroup.updateMany({}, { $pull: { members: lead._id } });
  res.json({ success: true });
});

router.put("/leads/:id/stage", auth, async (req, res) => {
  try {
    const lead = await loadLead(req, res); if (!lead) return;
    const r = await L.changeStage(lead, req.body.pipeline || req.body.stage, req.user.username, { lostReason: req.body.lostReason });
    res.json({ success: true, lead: r.lead, effects: r.effects || {} });
  } catch (e) { fail(res, e); }
});

router.put("/leads/:id/assign", auth, requireAdmin, async (req, res) => {
  const lead = await loadLead(req, res); if (!lead) return;
  const username = String(req.body.assignedTo || "").trim();
  if (username && !(await User.exists({ username, active: { $ne: false } }))) return res.status(400).json({ success: false, message: "Unknown user" });
  await L.assignLead(lead, username, req.user.username);
  res.json({ success: true, lead });
});

router.post("/leads/:id/remarks", auth, async (req, res) => {
  try {
    const lead = await loadLead(req, res); if (!lead) return;
    const text = String(req.body.remark || "").trim();
    if (!text) return res.status(400).json({ success: false, message: "Remark cannot be empty" });
    await L.addRemark(lead, text, req.user.username);
    // optional follow-up in the same call
    if (req.body.reminder) { lead.reminder = new Date(req.body.reminder); await lead.save(); await L.logActivity({ lead, user: req.user.username, type: "reminder", to: lead.reminder.toISOString() }); }
    if (req.body.pipeline && req.body.pipeline !== lead.pipeline) await L.changeStage(lead, req.body.pipeline, req.user.username, { lostReason: req.body.lostReason });
    res.json({ success: true, lead: await Lead.findById(lead._id) });
  } catch (e) { fail(res, e); }
});

router.delete("/leads/:id/remarks/:rid", auth, requireAdmin, async (req, res) => {
  const lead = await Lead.findById(req.params.id);
  if (!lead) return res.status(404).json({ success: false });
  lead.remarks.pull({ _id: req.params.rid });
  await lead.save();
  res.json({ success: true, lead });
});

router.get("/leads/:id/timeline", auth, async (req, res) => {
  const lead = await loadLead(req, res); if (!lead) return;
  const items = await Activity.find({ lead: lead._id }).sort({ at: -1 }).limit(200).lean();
  res.json({ success: true, timeline: items });
});

// ── Bulk operations ─────────────────────────────────────────────────────────
router.post("/leads/bulk", auth, async (req, res) => {
  try {
    const { ids = [], action, value, filters, search, view, selectAll } = req.body || {};
    const settings = await S.getSettings();
    let match;
    if (selectAll) match = await buildLeadQuery({ filters, search, view, user: req.user, settings });
    else {
      const valid = ids.filter(isId);
      if (!valid.length) return res.status(400).json({ success: false, message: "No leads selected" });
      match = { _id: { $in: valid }, ...(req.user.role === "admin" ? {} : { assignedTo: req.user.username }) };
    }
    const leads = await Lead.find(match).limit(5000);
    let done = 0;
    for (const lead of leads) {
      if (action === "stage") { await L.changeStage(lead, value, req.user.username); done++; }
      else if (action === "assign" && req.user.role === "admin") { await L.assignLead(lead, String(value || ""), req.user.username); done++; }
      else if (action === "addTag") { lead.tags = [...new Set([...(lead.tags || []), String(value)])]; await lead.save(); done++; }
      else if (action === "removeTag") { lead.tags = (lead.tags || []).filter((t) => t !== String(value)); await lead.save(); done++; }
      else if (action === "delete" && req.user.role === "admin") { await lead.deleteOne(); done++; }
    }
    res.json({ success: true, affected: done });
  } catch (e) { fail(res, e); }
});

// Import rows [{name, phone, email, source, product, pipeline, assignedTo, remark, cf: {...}}]
router.post("/leads/import", auth, async (req, res) => {
  try {
    const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 5000) : [];
    const s = await S.getSettings();
    const result = { created: 0, duplicates: 0, invalid: 0, errors: [] };
    for (const [i, r] of rows.entries()) {
      try {
        const cf = {};
        for (const f of s.customFields) {
          const v = r[`cf.${f.key}`] ?? r[f.label] ?? r[f.key];
          if (v !== undefined && v !== "") cf[f.key] = v;
        }
        await L.createLead({ ...r, customFields: { ...(r.customFields || {}), ...cf }, source: r.source || "Import" }, {
          by: req.user.username, autoAssign: req.user.role === "admin" && !r.assignedTo, notify: false,
        });
        result.created++;
      } catch (e) {
        if (e.code === "DUPLICATE") result.duplicates++; else { result.invalid++; if (result.errors.length < 20) result.errors.push({ row: i + 2, message: e.message }); }
      }
    }
    res.json({ success: true, ...result });
  } catch (e) { fail(res, e); }
});

// Hand every unassigned lead to the team round-robin.
router.post("/leads/distribute", auth, requireAdmin, async (req, res) => {
  const leads = await Lead.find({ $or: [{ assignedTo: "" }, { assignedTo: null }] }).sort({ createdAt: 1 }).limit(5000);
  let n = 0;
  for (const lead of leads) {
    const who = await L.nextAssignee();
    if (!who) return res.status(400).json({ success: false, message: "No sales reps available for assignment" });
    await L.assignLead(lead, who, req.user.username); n++;
  }
  res.json({ success: true, message: `Distributed ${n} leads`, distributed: n });
});

// Auto-assignment toggle + excluded reps
router.get("/assignment", auth, requireAdmin, async (req, res) => {
  const s = await S.getSettings();
  const reps = await User.find({ role: "user", active: { $ne: false } }).sort({ username: 1 }).select("username").lean();
  res.json({ success: true, autoAssign: s.assignment.autoAssign, excludedUsers: s.assignment.excludedUsers, reps: reps.map((r) => r.username) });
});
router.put("/assignment", auth, requireAdmin, async (req, res) => {
  await S.saveSettings({ assignment: { autoAssign: !!req.body.autoAssign, excludedUsers: Array.isArray(req.body.excludedUsers) ? req.body.excludedUsers : [] } }, req.user.username);
  res.json({ success: true });
});

// ── WhatsApp from a lead ────────────────────────────────────────────────────
router.post("/leads/:id/message", auth, async (req, res) => {
  try {
    const lead = await loadLead(req, res); if (!lead) return;
    const { text, template } = req.body || {};
    let r;
    if (template?.name) r = await wa.sendTemplate(lead.phone, template.name, template.language || "en", template.components || []);
    else if (text && String(text).trim()) r = await wa.sendText(lead.phone, String(text).trim());
    else return res.status(400).json({ success: false, message: "Message text or template is required" });
    lead.conversations.push({ botReply: template?.name ? `[template] ${template.name}` : String(text).trim(), direction: "out" });
    lead.lastInteracted = new Date();
    await lead.save();
    await L.logActivity({ lead, user: req.user.username, type: "message", note: template?.name ? `template: ${template.name}` : String(text).slice(0, 200) });
    res.json({ success: true, result: r });
  } catch (e) {
    res.status(e.status || 500).json({ success: false, message: e.code === 131047 ? "The 24-hour WhatsApp window is closed for this contact — send an approved template instead." : e.message, code: e.code });
  }
});

// ── Lead assistant (AI) ─────────────────────────────────────────────────────
router.post("/leads/:id/assistant", auth, async (req, res) => {
  try {
    const lead = await loadLead(req, res); if (!lead) return;
    const question = String(req.body.question || "").trim();
    if (!question) return res.status(400).json({ success: false, message: "Ask a question" });
    const s = await S.getSettings();
    const stage = S.findStage(s, lead.pipeline);
    const ctx = {
      name: lead.name, phone: lead.phone, email: lead.email, company: lead.company, city: lead.city, source: lead.source, interestedIn: lead.product,
      stage: stage?.label, temperature: lead.temperature, assignedTo: lead.assignedTo, customFields: lead.customFields, tags: lead.tags,
      reminder: lead.reminder, createdAt: lead.createdAt,
      remarks: (lead.remarks || []).slice(-15).map((r) => ({ at: r.timestamp, by: r.by, remark: r.remark })),
      whatsapp: (lead.conversations || []).slice(-15),
    };
    const history = Array.isArray(req.body.history) ? req.body.history.slice(-8).filter((m) => m && ["user", "assistant"].includes(m.role)) : [];
    const answer = await ai.chat([
      { role: "system", content: `${await S.getPrompt("leadAssistant")}\n\nLEAD DATA (JSON):\n${JSON.stringify(ctx)}` },
      ...history, { role: "user", content: question },
    ], { maxTokens: 600 });
    res.json({ success: true, answer });
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});

router.post("/leads/:id/summarize", auth, async (req, res) => {
  try {
    const lead = await loadLead(req, res); if (!lead) return;
    const text = [
      ...(lead.remarks || []).map((r) => `[${new Date(r.timestamp).toISOString().slice(0, 10)}] ${r.by || "rep"}: ${r.remark}`),
      ...(lead.conversations || []).slice(-20).map((c) => (c.direction === "out" ? `Us: ${c.botReply}` : `Lead: ${c.userMsg}`)),
    ].join("\n");
    if (!text.trim()) return res.json({ success: true, summary: "No remarks or conversation yet." });
    const summary = await ai.chat([
      { role: "system", content: `${await S.getPrompt("leadAssistant")}\nSummarise this lead's history in 4-6 short bullet points: interest, objections, last contact, and the recommended next step.` },
      { role: "user", content: text.slice(-9000) },
    ], { maxTokens: 400 });
    lead.aiSummary = summary; lead.aiSummaryAt = new Date(); await lead.save();
    res.json({ success: true, summary });
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});

// ── Lead groups (broadcast lists) ───────────────────────────────────────────
const groupScope = (user) => user.role === "admin" ? {} : { createdBy: user.username };
const missingGroup = (res) => res.status(404).json({ success: false, message: "Lead group not found" });
const groupRoute = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => fail(res, e));
const groupFilter = (req) => ({ _id: req.params.id, ...groupScope(req.user) });

router.param("id", (req, res, next, id) => {
  if (req.path.startsWith("/lead-groups/") && !isId(id)) return missingGroup(res);
  next();
});

async function groupLeadIds(req) {
  const ids = req.body?.leadIds ?? [];
  if (!Array.isArray(ids) || ids.length > 200 || !ids.every((id) => typeof id === "string" && isId(id))) {
    throw new L.LeadError("Supply up to 200 valid lead IDs");
  }
  const scope = req.user.role === "admin" ? {} : { assignedTo: req.user.username };
  const leads = await Lead.find({ _id: { $in: ids }, ...scope }).select("_id").lean();
  return leads.map(({ _id }) => _id);
}

router.get("/lead-groups", auth, groupRoute(async (req, res) => {
  const groups = await LeadGroup.find(groupScope(req.user)).sort({ name: 1 }).select("-members").lean();
  res.json({ success: true, groups });
}));
router.post("/lead-groups", auth, groupRoute(async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 100) return res.status(400).json({ success: false, message: "Enter a group name up to 100 characters" });
  const members = await groupLeadIds(req);
  const description = typeof req.body.description === "string" ? req.body.description.trim().slice(0, 500) : "";
  const group = await LeadGroup.create({ name, description, createdBy: req.user.username, members });
  res.status(201).json({ success: true, group });
}));
router.put("/lead-groups/:id", auth, groupRoute(async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 100) return res.status(400).json({ success: false, message: "Enter a group name up to 100 characters" });
  const group = await LeadGroup.findOneAndUpdate(groupFilter(req), { $set: { name } }, { new: true });
  if (!group) return missingGroup(res);
  res.json({ success: true, group });
}));
router.post("/lead-groups/:id/members", auth, groupRoute(async (req, res) => {
  const ids = await groupLeadIds(req);
  const group = await LeadGroup.findOneAndUpdate(groupFilter(req), { $addToSet: { members: { $each: ids } } }, { new: true });
  if (!group) return missingGroup(res);
  res.json({ success: true });
}));
router.delete("/lead-groups/:id/members/:leadId", auth, groupRoute(async (req, res) => {
  if (!isId(req.params.leadId)) return res.status(400).json({ success: false, message: "Invalid lead ID" });
  const result = await LeadGroup.updateOne(groupFilter(req), { $pull: { members: req.params.leadId } });
  if (!result.matchedCount) return missingGroup(res);
  res.json({ success: true });
}));
router.delete("/lead-groups/:id", auth, groupRoute(async (req, res) => {
  const result = await LeadGroup.deleteOne(groupFilter(req));
  if (!result.deletedCount) return missingGroup(res);
  res.json({ success: true });
}));
router.get("/lead-groups/:id/members", auth, groupRoute(async (req, res) => {
  const group = await LeadGroup.findOne(groupFilter(req)).lean();
  if (!group) return missingGroup(res);
  const scope = req.user.role === "admin" ? {} : { assignedTo: req.user.username };
  const leads = await Lead.find({ _id: { $in: group.members }, ...scope }).select("name phone pipeline assignedTo").sort({ name: 1 }).lean();
  res.json({ success: true, group: { _id: group._id, name: group.name }, leads });
}));

module.exports = router;
