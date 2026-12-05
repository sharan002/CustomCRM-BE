// Meta webhooks (WhatsApp messages + Lead Ads) and the public lead API — inside ONE workspace's context.
//
// Two addresses reach this code:
//   • the shared address on the platform domain — routes/sharedWebhooks.js finds the workspace (verify token,
//     phone number id, page id, API key) and calls the handlers below inside it.  e.g. https://botkovai.in/webhooks/meta
//   • the workspace's own address  {platform}/t/<workspace>/webhooks/meta  (middleware/tenant.js picks the workspace).
//
// Signatures: an event is trusted when it is signed with the workspace's own Meta app secret, or with the platform's
// Meta app secret (one-click WhatsApp). With no secret configured anywhere, signatures are not checked (development).
const router = require("express").Router();
const crypto = require("crypto");
const env = require("../config/env");
const tenancy = require("../services/tenancy");
const inbound = require("../services/inbound");
const L = require("../services/leadService");

function signedWith(req, secret) {
  if (!secret) return false;
  const sig = req.get("x-hub-signature-256") || "";
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody || Buffer.alloc(0)).digest("hex");
  try { return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)); } catch { return false; }
}

// Must be called inside the workspace's context.
function trusted(req) {
  const own = env.whatsapp.appSecret;                  // workspace's app secret (or the platform's, if connected in one click)
  const platformSecret = tenancy.platform().meta.appSecret;
  if (signedWith(req, own) || signedWith(req, platformSecret)) return true;
  return !own && !platformSecret;
}

async function handleChange(change) {
  if (change.field === "messages") return inbound.handleWhatsAppValue(change.value || {});
  if (change.field === "leadgen") return inbound.handleLeadgen(change.value || {});
  // template status, quality, account updates
  return require("./whatsappEvents").processEvents({ entry: [{ changes: [change] }] }, require("../services/realtime").getIo());
}
const runChange = (change) => handleChange(change).catch((e) => console.error(`webhook ${change.field} failed (${tenancy.currentTenant()?.slug}):`, e.response?.data?.error?.message || e.message));

router.get("/webhooks/meta", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && env.whatsapp.verifyToken && req.query["hub.verify_token"] === env.whatsapp.verifyToken) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  res.sendStatus(403);
});

router.post("/webhooks/meta", (req, res) => {
  if (!trusted(req)) return res.sendStatus(401);
  res.sendStatus(200); // ack immediately, process async (Meta retries on slow responses)
  const body = req.body || {};
  (async () => {
    for (const entry of body.entry || []) for (const change of entry.changes || []) await runChange(change);
  })();
});

// ── Public lead intake (website forms, Zapier, Google Ads lead forms …) ─────
async function createPublicLead(req, res) {
  if (!env.leadApiKey || req.get("x-api-key") !== env.leadApiKey) return res.status(401).json({ success: false, message: "Invalid API key" });
  try {
    const b = req.body || {};
    const known = ["name", "phone", "email", "company", "designation", "city", "location", "source", "product", "campaign", "tags", "pipeline", "temperature", "assignedTo", "customFields", "message"];
    const input = Object.fromEntries(known.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
    input.source = input.source || "Website";
    if (input.message) { input.remark = `Message from enquiry form: ${String(input.message).slice(0, 500)}`; delete input.message; }
    const lead = await L.createLead(input, { by: "system" });
    res.status(201).json({ success: true, id: lead._id });
  } catch (e) {
    if (e.code === "DUPLICATE") {
      const ex = e.existing;
      if (req.body?.message) { ex.remarks.push({ remark: `Enquired again via ${req.body.source || "Website"}: ${String(req.body.message).slice(0, 500)}`, by: "system" }); await ex.save(); }
      return res.status(200).json({ success: true, duplicate: true, id: ex._id });
    }
    res.status(e.status || 500).json({ success: false, message: e.message });
  }
}
router.post("/api/public/leads", createPublicLead);

module.exports = router;
module.exports.handleChange = handleChange;
module.exports.runChange = runChange;
module.exports.trusted = trusted;
module.exports.signedWith = signedWith;
module.exports.createPublicLead = createPublicLead;
