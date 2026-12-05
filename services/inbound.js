// Turns inbound events (WhatsApp messages, Meta Lead Ads, public form posts) into CRM leads.
const tenv = require("../config/tenantEnv"); // per-workspace connector values (SaaS)
const axios = require("axios");
const env = require("../config/env");
const { Lead, TempLead, User } = require("../models");
const { getSettings, interpolate } = require("./settings");
const { normalizePhone } = require("./phone");
const L = require("./leadService");
const realtime = require("./realtime");
const wa = require("../integrations/whatsapp");

function messageText(m) {
  switch (m.type) {
    case "text": return m.text?.body || "";
    case "button": return m.button?.text || m.button?.payload || "[button]";
    case "interactive": return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || "[interactive reply]";
    case "image": return `[image]${m.image?.caption ? " " + m.image.caption : ""}`;
    case "document": return `[document] ${m.document?.filename || ""}`;
    case "audio": return "[voice message]";
    case "video": return "[video]";
    case "location": return `[location] ${m.location?.latitude},${m.location?.longitude}`;
    default: return `[${m.type}]`;
  }
}

// Looks the clicked ad up in the CTWA ad mapping (Meta Ads Manager screen).
async function resolveCtwaAd(referral) {
  if (!referral?.source_id) return null;
  try {
    const { CtwaAd } = require("../modules/ctwaAds");
    return await CtwaAd.findOne({ metaAdId: String(referral.source_id) }).lean();
  } catch { return null; }
}

async function handleWhatsAppValue(value) {
  const contacts = Object.fromEntries((value.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
  for (const m of value.messages || []) {
    try {
      const phone = normalizePhone(`+${m.from}`);
      if (!phone) continue;
      const text = messageText(m);
      const profile = contacts[m.from] || "";

      // Messages from our own staff never become leads. "login"/"logout" go to the attendance module.
      const staff = await User.findOne({ userNumber: phone }).select("_id").lean();
      if (staff) {
        const cmd = text.trim().toLowerCase();
        if (cmd === "login" || cmd === "logout") {
          const ws = require("./tenancy").currentTenant();
          const prefix = ws ? `/t/${ws.slug}` : ""; // route the hook to this workspace
          await axios.post(`http://127.0.0.1:${env.port}${prefix}/attendance/whatsapp-command`, { from: phone, command: cmd },
            { headers: tenv.ATTENDANCE_SECRET ? { "x-attendance-secret": tenv.ATTENDANCE_SECRET } : {}, timeout: 15000 }).catch((e) => console.error("attendance command failed:", e.message));
        }
        continue;
      }
      let lead = await Lead.findOne({ phone });
      let isNew = false;

      const referral = m.referral || null;
      const ad = referral ? await resolveCtwaAd(referral) : null;
      const ctwa = referral ? {
        adId: referral.source_id || null, ctwaClid: referral.ctwa_clid || null, headline: referral.headline || null,
        sourceUrl: referral.source_url || null, clickedAt: new Date(),
      } : undefined;

      if (!lead) {
        const temp = await TempLead.findOne({ phone });
        lead = await L.createLead({
          name: profile || temp?.name || "Unknown", phone,
          source: temp ? "Bulk Campaign" : referral ? "Meta Ads (CTWA)" : "WhatsApp",
          campaign: temp?.campaignName || ad?.name || "",
          product: ad?.product || "", assignedTo: ad?.assignedTo || "",
          ctwa,
        }, { by: "system" });
        if (temp) await temp.deleteOne();
        isNew = true;
      } else if (ctwa && !lead.ctwa?.ctwaClid) {
        lead.ctwa = ctwa;
        if (ad?.product && !lead.product) lead.product = ad.product;
      }
      lead.conversations.push({ userMsg: text, direction: "in" });
      lead.lastInteracted = new Date();
      lead.lastActivityAt = new Date();
      if (lead.name === "Unknown" && profile) lead.name = profile;
      await lead.save();
      await L.logActivity({ lead, user: "system", type: "message", from: "in", note: text.slice(0, 200) });
      realtime.toUser(lead.assignedTo, "lead_message", { id: lead._id, name: lead.name, text: text.slice(0, 120) });
      realtime.toAdmins("lead_message", { id: lead._id, name: lead.name, text: text.slice(0, 120) });

      if (isNew && ad?.greeting && wa.isConfigured()) {
        const greeting = interpolate(ad.greeting, { name: lead.name === "Unknown" ? "there" : lead.name, product: ad.product });
        wa.sendText(phone, greeting).then(() => Lead.updateOne({ _id: lead._id }, { $push: { conversations: { botReply: greeting, direction: "out" } } })).catch((e) => console.error("greeting failed:", e.message));
      }
    } catch (e) { console.error("inbound WhatsApp message failed:", e.message); }
  }
}

// Meta Lead Ads (instant forms): the webhook only carries ids — the answers are fetched from the Graph API.
async function handleLeadgen(value) {
  const leadgenId = String(value.leadgen_id || "");
  if (!leadgenId) return;
  if (await Lead.exists({ leadgenId })) return; // already processed
  const token = env.meta.pageAccessToken;
  if (!token) { console.warn("Lead Ads webhook received but META_PAGE_ACCESS_TOKEN is not set"); return; }
  const r = await axios.get(`${(process.env.META_GRAPH_BASE || "https://graph.facebook.com").replace(/[/]+$/, "")}/${env.whatsapp.graphVersion}/${leadgenId}`, {
    params: { access_token: token, fields: "field_data,created_time,ad_id,ad_name,adset_id,campaign_id,campaign_name,form_id" },
  });
  const d = r.data || {};
  const f = Object.fromEntries((d.field_data || []).map((x) => [String(x.name).toLowerCase(), Array.isArray(x.values) ? x.values.join(", ") : x.values]));
  const pick = (...keys) => keys.map((k) => f[k]).find(Boolean) || "";
  const name = pick("full_name", "name") || [pick("first_name"), pick("last_name")].filter(Boolean).join(" ");
  const phone = normalizePhone(pick("phone_number", "phone", "mobile_number", "whatsapp_number"));
  if (!phone) { console.warn(`Lead Ads lead ${leadgenId} has no phone number — skipped`); return; }

  const s = await getSettings();
  const core = new Set(["full_name", "name", "first_name", "last_name", "phone_number", "phone", "mobile_number", "whatsapp_number", "email", "city", "company_name", "job_title"]);
  const customFields = {}, extras = [];
  for (const [k, v] of Object.entries(f)) {
    if (core.has(k)) continue;
    const def = (s.customFields || []).find((c) => c.key === k.replace(/\W+/g, "_") || c.label.toLowerCase() === k.replace(/_/g, " "));
    if (def) customFields[def.key] = v; else extras.push(`${k.replace(/_/g, " ")}: ${v}`);
  }
  const existing = await Lead.findOne({ phone });
  if (existing) {
    existing.leadgenId = existing.leadgenId || leadgenId;
    existing.remarks.push({ remark: `Submitted a Meta Lead Ad form again${d.campaign_name ? ` (${d.campaign_name})` : ""}${extras.length ? " — " + extras.join("; ") : ""}`, by: "system" });
    await existing.save();
    return;
  }
  const lead = await L.createLead({
    name: name || "Unknown", phone, email: pick("email"), city: pick("city"), company: pick("company_name"), designation: pick("job_title"),
    source: "Meta Lead Ads", campaign: d.campaign_name || "", leadgenId, customFields,
    remark: extras.length ? `Form answers — ${extras.join("; ")}` : undefined,
  }, { by: "system" });
  if (d.ad_id) { lead.ctwa = { ...(lead.ctwa || {}), adId: d.ad_id, adsetId: d.adset_id, campaignId: d.campaign_id }; await lead.save(); }
}

module.exports = { handleWhatsAppValue, handleLeadgen };
