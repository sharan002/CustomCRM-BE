// Meta Conversions API — reports CRM stage changes back to Meta so ad campaigns
// optimise for lead QUALITY. Which stage sends which event is configured in
// Settings → Pipeline → "Meta event" (e.g. Qualified → Lead, Won → Purchase).
const tenv = require("../config/tenantEnv"); // per-workspace connector values (SaaS)
const axios = require("axios");

const cfg = () => ({
  version: tenv.META_CAPI_API_VERSION || "v21.0",
  datasetId: tenv.META_CAPI_DATASET_ID,
  token: tenv.META_CAPI_ACCESS_TOKEN,
  testCode: tenv.META_CAPI_TEST_EVENT_CODE || null,
  leadSource: tenv.META_CAPI_LEAD_EVENT_SOURCE || "CRM",
  eventSource: tenv.META_CAPI_EVENT_SOURCE || "generic-crm",
  ctwaDataset: tenv.META_CTWA_DATASET_ID,
  ctwaToken: tenv.META_CTWA_ACCESS_TOKEN,
  waba: tenv.WABA_ID,
  waToken: tenv.WHATSAPP_TOKEN,
});

const isConfigured = () => {
  const c = cfg();
  return !!((c.datasetId && c.token) || (c.ctwaDataset && (c.ctwaToken || c.token || c.waToken) && c.waba));
};

const STANDARD = new Set(["Lead", "Purchase", "Contact", "Schedule", "SubmitApplication", "CompleteRegistration", "InitiateCheckout", "AddToCart", "ViewContent", "Subscribe", "StartTrial"]);

async function sendStageEvent(lead, stage, { currency = "USD" } = {}) {
  const eventName = stage?.metaEvent;
  if (!eventName) return { success: false, skipped: true, message: "Stage has no Meta event mapped." };
  const c = cfg();

  // Click-to-WhatsApp lead
  if (!lead.leadgenId && lead.ctwa?.ctwaClid) {
    const token = c.ctwaToken || c.token || c.waToken;
    if (!c.ctwaDataset || !token || !c.waba) return { success: false, skipped: true, message: "CTWA Conversions API not configured (META_CTWA_DATASET_ID / WABA_ID)." };
    const name = STANDARD.has(eventName) ? eventName : "Lead";
    const payload = { data: [{
      event_name: name, event_time: Math.floor(Date.now() / 1000), action_source: "business_messaging", messaging_channel: "whatsapp",
      user_data: { whatsapp_business_account_id: String(c.waba).trim(), ctwa_clid: lead.ctwa.ctwaClid },
      ...(name === "Purchase" && lead.deal?.value ? { custom_data: { currency: lead.deal.currency || currency, value: Number(lead.deal.value) } } : {}),
    }] };
    if (c.testCode) payload.test_event_code = c.testCode;
    try {
      const r = await axios.post(`https://graph.facebook.com/${c.version}/${c.ctwaDataset}/events`, payload, { headers: { Authorization: `Bearer ${String(token).trim()}` } });
      return { success: true, message: `CTWA ${name} sent (${r.data?.events_received ?? 1} received).` };
    } catch (err) {
      return { success: false, message: err.response?.data?.error?.message || err.message };
    }
  }

  // Instant-form (Lead Ads) lead
  if (!c.datasetId || !c.token) return { success: false, skipped: true, message: "Meta CAPI not configured (META_CAPI_DATASET_ID / META_CAPI_ACCESS_TOKEN)." };
  if (!lead.leadgenId) return { success: false, skipped: true, message: "Lead has no Meta lead_id — it did not come from a Meta Lead Ad." };
  const payload = { data: [{
    action_source: "system_generated",
    custom_data: { event_source: c.eventSource, lead_event_source: c.leadSource },
    event_name: eventName,
    event_time: Math.floor(Date.now() / 1000),
    user_data: { lead_id: String(lead.leadgenId) },
  }] };
  if (c.testCode) payload.test_event_code = c.testCode;
  try {
    const r = await axios.post(`https://graph.facebook.com/${c.version}/${c.datasetId}/events`, payload, { headers: { Authorization: `Bearer ${c.token}` } });
    return { success: true, message: `Sent to Meta (${r.data?.events_received ?? 1} received).` };
  } catch (err) {
    return { success: false, message: err.response?.data?.error?.message || err.message };
  }
}

module.exports = { sendStageEvent, isConfigured };
