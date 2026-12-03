// Single webhook endpoint for Meta (WhatsApp messages + Lead Ads). Configure in your Meta App:
//   Callback URL : {PUBLIC_URL}/webhooks/meta        Verify token: WA_VERIFY_TOKEN
//   Subscribe    : WhatsApp → "messages";   Page → "leadgen"
const router = require("express").Router();
const crypto = require("crypto");
const env = require("../config/env");
const inbound = require("../services/inbound");
const L = require("../services/leadService");
const { Lead } = require("../models");

router.get("/webhooks/meta", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && env.whatsapp.verifyToken && req.query["hub.verify_token"] === env.whatsapp.verifyToken) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  res.sendStatus(403);
});

function validSignature(req) {
  if (!env.whatsapp.appSecret) return true; // verification disabled until META_APP_SECRET is set
  const sig = req.get("x-hub-signature-256") || "";
  const expected = "sha256=" + crypto.createHmac("sha256", env.whatsapp.appSecret).update(req.rawBody || Buffer.alloc(0)).digest("hex");
  try { return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)); } catch { return false; }
}

router.post("/webhooks/meta", (req, res) => {
  if (!validSignature(req)) return res.sendStatus(401);
  res.sendStatus(200); // ack immediately, process async (Meta retries on slow responses)
  const body = req.body || {};
  (async () => {
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        try {
          if (change.field === "messages") await inbound.handleWhatsAppValue(change.value || {});
          else if (change.field === "leadgen") await inbound.handleLeadgen(change.value || {});
          else await require("./whatsappEvents").processEvents({ entry: [{ changes: [change] }] }, require("../services/realtime").getIo()); // template status, quality, account updates
        } catch (e) { console.error(`webhook ${change.field} failed:`, e.response?.data?.error?.message || e.message); }
      }
    }
  })();
});

// ── Public lead intake (website forms, Zapier, Google Ads lead forms …) ─────
router.post("/api/public/leads", async (req, res) => {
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
});

module.exports = router;
