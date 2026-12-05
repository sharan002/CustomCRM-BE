// Shared endpoints on the platform domain — ONE address for every workspace (e.g. https://botkovai.in/webhooks/meta).
//
//   GET  /webhooks/meta      Meta's verification handshake. Every workspace has its OWN verify token; the token tells
//                            which workspace is being verified. The platform's own token (admin panel → Meta app) works too.
//   POST /webhooks/meta      Meta events. Each change is delivered to the workspace that owns its WhatsApp phone number,
//                            WhatsApp Business Account or Facebook Page, after checking it was signed by that workspace's
//                            Meta app secret or by the platform's.
//   POST /api/public/leads   Website / Zapier leads. The x-api-key says which workspace it is.
//
// Mounted before the workspace middleware, so these exact paths never fall back to a default workspace.
const router = require("express").Router();
const crypto = require("crypto");
const tenancy = require("../services/tenancy");
const routing = require("../services/routing");
const W = require("./webhooks");

const ready = (req, res, next) => (tenancy.isReady() ? next() : res.sendStatus(503));
const safeEqual = (a, b) => { const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || "")); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const usable = (t) => t && t.status === "active" && t.access.status !== "expired";

router.get("/webhooks/meta", ready, async (req, res) => {
  const token = String(req.query["hub.verify_token"] || "");
  if (req.query["hub.mode"] !== "subscribe" || !token) return res.sendStatus(403);
  const platformToken = tenancy.platform().meta.verifyToken;
  if (platformToken && safeEqual(token, platformToken)) return res.status(200).send(String(req.query["hub.challenge"] ?? ""));
  const t = await routing.find("verify", token);
  if (t) {
    console.log(`✅ Meta webhook verified for workspace ${t.slug}`);
    return res.status(200).send(String(req.query["hub.challenge"] ?? ""));
  }
  res.sendStatus(403);
});

// Which workspace does this change belong to?
async function workspaceOf(entry, change) {
  const v = change.value || {};
  if (change.field === "leadgen") return routing.find("page", v.page_id || entry.id);
  const phone = v.metadata?.phone_number_id;
  return (phone && (await routing.find("phone", phone))) || routing.find("waba", entry.id);
}

router.post("/webhooks/meta", ready, async (req, res) => {
  try {
    const jobs = [];
    let rejected = 0;
    for (const entry of req.body?.entry || []) {
      for (const change of entry.changes || []) {
        const t = await workspaceOf(entry, change);
        if (!usable(t)) continue; // unknown number / page, or a suspended / expired workspace
        const ok = await tenancy.runAs(t, async () => W.trusted(req));
        if (ok) jobs.push({ t, change }); else rejected++;
      }
    }
    if (!jobs.length && rejected) return res.sendStatus(401);
    res.sendStatus(200); // ack fast; Meta retries slow or failed deliveries
    for (const { t, change } of jobs) await tenancy.runAs(t, () => W.runChange(change)).catch(() => {});
  } catch (e) {
    console.error("shared webhook failed:", e.message);
    if (!res.headersSent) res.sendStatus(500);
  }
});

router.post("/api/public/leads", ready, async (req, res) => {
  const t = await routing.find("leadKey", req.get("x-api-key") || "");
  if (!t) return res.status(401).json({ success: false, message: "Invalid API key" });
  if (!usable(t)) return res.status(403).json({ success: false, message: "This workspace is not active." });
  await tenancy.runAs(t, () => W.createPublicLead(req, res));
});

module.exports = router;
