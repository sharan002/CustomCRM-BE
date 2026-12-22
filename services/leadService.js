// Core lead operations shared by the REST routes, the WhatsApp/Meta webhooks and the
// public intake API — so assignment, activity logging, stage side-effects (Meta events,
// notifications) behave identically no matter how a lead enters or changes.
const { Lead, User, Activity, Settings } = require("../models");
const { getSettings, findStage, firstOpenStage, findTemperature, getPrompt } = require("./settings");
const { normalizePhone, isValidPhone } = require("./phone");
const realtime = require("./realtime");
const ai = require("./ai");
const capi = require("../integrations/metaCapi");
const wa = require("../integrations/whatsapp");

async function logActivity({ lead, user = "system", type, from = "", to = "", note = "", at }) {
  try {
    await Activity.create({
      lead: lead?._id, leadName: lead?.name || "", leadPhone: lead?.phone || "",
      user, type, from: String(from ?? ""), to: String(to ?? ""), note: String(note || "").slice(0, 1000), at: at || new Date(),
    });
  } catch (e) { console.error("activity log failed:", e.message); }
}

// Round-robin over active sales reps (role "user") who are not excluded in Settings.
async function nextAssignee() {
  const s = await getSettings();
  if (s.assignment?.autoAssign === false) return "";
  const excluded = new Set(s.assignment?.excludedUsers || []);
  const reps = (await User.find({ role: "user", active: { $ne: false } }).sort({ username: 1 }).select("username").lean())
    .map((u) => u.username).filter((u) => !excluded.has(u));
  if (!reps.length) return "";
  const doc = await Settings.findOneAndUpdate({ key: "rr_cursor" }, { $inc: { value: 1 } }, { upsert: true, new: true });
  const n = Number(doc.value) || 1;
  return reps[(n - 1) % reps.length];
}

// Keeps only keys defined in Settings → Custom fields and coerces values to their types.
function sanitizeCustomFields(settings, input = {}) {
  const out = {};
  for (const f of settings.customFields || []) {
    if (!(f.key in input)) continue;
    let v = input[f.key];
    if (v === "" || v === null || v === undefined) { out[f.key] = null; continue; }
    switch (f.type) {
      case "number": case "currency": v = Number(v); if (Number.isNaN(v)) v = null; break;
      case "checkbox": v = v === true || v === "true" || v === "yes" || v === 1 || v === "1"; break;
      case "date": { const d = new Date(v); v = Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); break; }
      case "multiselect": v = Array.isArray(v) ? v.map(String) : String(v).split(",").map((x) => x.trim()).filter(Boolean); break;
      case "select": v = String(v); break;
      default: v = String(v).trim();
    }
    out[f.key] = v;
  }
  return out;
}

class LeadError extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

async function createLead(input = {}, { by = "system", autoAssign = true, notify = true } = {}) {
  const s = await getSettings();
  const phone = normalizePhone(input.phone);
  if (!isValidPhone(phone)) throw new LeadError("A valid phone number is required");
  // SaaS plan lead limit — applies to leads added by people (manual, import). Leads arriving on their own
  // (WhatsApp, Meta forms, website API: by "system") are still captured so no customer enquiry is lost.
  if (by !== "system") {
    try { await require("./plans").assertCanAddLead(); }
    catch (e) { throw new LeadError(e.message, 402, { code: "PLAN_LIMIT", upgradeRequired: true }); }
  }
  const existing = await Lead.findOne({ phone });
  if (existing) throw new LeadError("A lead with this phone number already exists", 409, { code: "DUPLICATE", existing });

  const stage = findStage(s, input.pipeline) || findStage(s, firstOpenStage(s));
  let assignedTo = typeof input.assignedTo === "string" ? input.assignedTo.trim() : "";
  if (!assignedTo && autoAssign) assignedTo = await nextAssignee();

  const missing = (s.customFields || []).filter((f) => f.required && (input.customFields?.[f.key] === undefined || input.customFields?.[f.key] === "")).map((f) => f.label);
  if (missing.length && by !== "system") throw new LeadError(`Required field(s) missing: ${missing.join(", ")}`);

  const lead = await Lead.create({
    name: String(input.name || "").trim() || "Unknown",
    phone,
    email: input.email || "", company: input.company || "", designation: input.designation || "",
    city: input.city || "", location: input.location || "",
    source: input.source || "", product: input.product || "", campaign: input.campaign || "",
    tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
    customFields: sanitizeCustomFields(s, input.customFields || {}),
    assignedTo, pipeline: stage.key, pipelineChangedAt: new Date(),
    temperature: "",
    reminder: input.reminder ? new Date(input.reminder) : null,
    leadgenId: input.leadgenId || null,
    ctwa: input.ctwa || undefined,
    createdBy: by,
  });

  if (input.remark) {
    lead.remarks.push({ remark: String(input.remark), by });
    await lead.save();
    await scoreTemperature(lead._id);
  }
  await logActivity({ lead, user: by, type: "lead_created", to: assignedTo, note: lead.source });
  if (notify && assignedTo) notifyAssigned(lead, assignedTo, s).catch(() => {});
  realtime.toAdmins("lead_created", { id: lead._id, name: lead.name });
  return lead;
}

async function notifyAssigned(lead, username, settings) {
  realtime.toUser(username, "lead_assigned", { id: lead._id, name: lead.name, phone: lead.phone });
  const tpl = settings.notifications?.newLeadTemplate;
  if (tpl?.name && wa.isConfigured()) {
    const u = await User.findOne({ username }).select("userNumber").lean();
    if (u?.userNumber) {
      await wa.sendTemplate(u.userNumber, tpl.name, tpl.language || "en", [
        { type: "body", parameters: [{ type: "text", text: lead.name }, { type: "text", text: lead.phone }] },
      ]).catch((e) => console.error("assign notify failed:", e.message));
    }
  }
}

async function assignLead(lead, username, by) {
  const from = lead.assignedTo;
  lead.assignedTo = username || "";
  await lead.save();
  await logActivity({ lead, user: by, type: "assign", from, to: username });
  if (username) notifyAssigned(lead, username, await getSettings()).catch(() => {});
  return lead;
}

async function changeStage(lead, stageKeyOrLabel, by, { lostReason = "" } = {}) {
  const s = await getSettings();
  const stage = findStage(s, stageKeyOrLabel);
  if (!stage) throw new LeadError(`Unknown pipeline stage "${stageKeyOrLabel}"`);
  if (lead.pipeline === stage.key) return { lead, stage, changed: false };
  const from = lead.pipeline;
  lead.pipeline = stage.key;
  lead.pipelineChangedAt = new Date();
  lead.lastActivityAt = new Date();
  if (stage.type === "won") lead.wonAt = lead.wonAt || new Date();
  if (stage.type === "lost" && lostReason) lead.lostReason = lostReason;
  if (stage.type !== "lost") lead.lostReason = "";
  await lead.save();
  await logActivity({ lead, user: by, type: "stage_change", from, to: stage.key, note: lostReason });

  const effects = {};
  if (stage.metaEvent && capi.isConfigured()) {
    const r = await capi.sendStageEvent(lead, stage, { currency: s.brand.currency });
    effects.meta = r;
    if (!r.skipped) {
      lead.metaEvents.push({ eventName: stage.metaEvent, stage: stage.key, success: !!r.success, message: r.message });
      await lead.save();
    }
  }
  // Stage notifications are opt-in per stage (Settings → Pipeline → "Notify").
  if (stage.notify) {
    realtime.toAdmins("stage_notification", { lead: lead.name, stage: stage.label, by });
    const tpl = s.notifications?.stageTemplate;
    if (tpl?.name && wa.isConfigured() && lead.assignedTo) {
      const u = await User.findOne({ username: lead.assignedTo }).select("userNumber").lean();
      if (u?.userNumber) wa.sendTemplate(u.userNumber, tpl.name, tpl.language || "en", [{ type: "body", parameters: [{ type: "text", text: lead.name }, { type: "text", text: stage.label }] }]).catch(() => {});
    }
  }
  return { lead, stage, changed: true, effects };
}

async function addRemark(lead, text, by) {
  const remarkTimestamp = new Date();
  lead.remarks.push({ remark: String(text).trim(), by, timestamp: remarkTimestamp });
  if (lead.reminder && lead.reminder < remarkTimestamp) {
    lead.reminder = null;
  }
  lead.lastInteracted = remarkTimestamp;
  lead.lastActivityAt = remarkTimestamp;
  await lead.save();
  await logActivity({ lead, user: by, type: "remark", note: text });
  await scoreTemperature(lead._id);
  return lead;
}

// AI Hot/Warm/Cold classification from the latest counselor remarks (prompt editable in Settings).
async function scoreTemperature(leadId) {
  try {
    if (!ai.isConfigured()) return null;
    const s = await getSettings();
    if (s.ai?.autoScore === false || !s.temperatures.length) return null;
    const lead = await Lead.findById(leadId);
    if (!lead || !lead.remarks.length) return null;
    const recentRemarks = (lead.remarks || [])
      .slice(-5)
      .map((r) => `[${new Date(r.timestamp).toLocaleDateString("en-IN")}] ${r.remark}`)
      .join("\n");
    if (!recentRemarks.trim()) return null;
    const options = s.temperatures.map((t) => t.label).join(", ");
    const sys = await getPrompt("leadScoring", { options });
    const raw = (await ai.chat([
      { role: "system", content: sys },
      {
        role: "user",
        content: `Lead: ${lead.name || "Unknown"}\nCourse Interest: ${lead.product || "Not specified"}\nRecent Counselor Remarks:\n${recentRemarks}\nClassify this lead:`,
      },
    ], { temperature: 0.2, maxTokens: 5 })).trim().toLowerCase();
    const normalized = raw.replace(/[^\w ]/g, "");
    let key = "";
    if (normalized === "hot" || normalized === "warm" || normalized === "cold") {
      key = findTemperature(s, normalized);
    } else {
      key = findTemperature(s, normalized);
    }
    if (key && key !== lead.temperature) {
      const from = lead.temperature;
      lead.temperature = key;
      await lead.save();
      await logActivity({ lead, user: "ai", type: "temperature", from, to: key });
    }
    return key || null;
  } catch (err) {
    console.error("AI remark status error:", err.message);
    return null;
  }
}

module.exports = { logActivity, nextAssignee, createLead, assignLead, changeStage, addRemark, scoreTemperature, sanitizeCustomFields, LeadError, notifyAssigned };
