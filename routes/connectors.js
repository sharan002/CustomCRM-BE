// Settings → Connectors API (admin only — mounted behind auth + requireAdmin in server.js).
//   GET  /connectors               catalog + status (secrets are NEVER returned, only a masked preview)
//   PUT  /connectors/:id           save { values:{KEY:"…"}, clear:["KEY"] }
//   POST /connectors/:id/test      test { values } (unsaved form values) against the real service
//   POST /connectors/maps/resolve  Google Maps link / "lat,lng" → coordinates
const router = require("express").Router();
const R = require("../config/connectorRegistry");
const C = require("../services/connectors");
const T = require("../services/connectorTests");
const { rateLimit } = require("../middleware/auth");

const labelOf = (group, key) => group.fields.find((f) => f.key === key)?.label || key;

router.get("/", (req, res) => res.json({ success: true, groups: C.catalog(), meta: C.meta() }));

// Cross-field rules that a single-field validator cannot express.
async function groupCheck(group, { set, del }, req) {
  const after = (k) => (k in set ? set[k] : del.includes(k) ? "" : C.effective(k));
  const changed = (...keys) => keys.some((k) => k in set || del.includes(k));
  const tenantId = require("../services/tenancy").currentTenant().id;
  const routing = require("../services/routing");
  const graph = require("../services/metaGraph");

  if (group.id === "attendance" && changed("OFFICE_LAT", "OFFICE_LNG")) {
    if (!!after("OFFICE_LAT") !== !!after("OFFICE_LNG")) return "Set both the office latitude and longitude (or clear both).";
  }
  // The shared webhook routes Meta events by these IDs, so a workspace must prove it really owns them
  // (its token can read them) and nobody else may have claimed them already.
  if (group.id === "whatsapp") {
    const token = after("WHATSAPP_TOKEN"), phoneNumberId = after("WA_PHONE_NUMBER_ID"), wabaId = after("WABA_ID");
    if (changed("WA_VERIFY_TOKEN") && after("WA_VERIFY_TOKEN")) {
      const c = await routing.conflict(tenantId, { verifyToken: after("WA_VERIFY_TOKEN") });
      if (c) return c;
    }
    if (changed("WHATSAPP_TOKEN", "WA_PHONE_NUMBER_ID", "WABA_ID") && (phoneNumberId || wabaId)) {
      const c = await routing.conflict(tenantId, { phoneNumberId, wabaId });
      if (c) return c;
      if (!token) return "Enter the access token too — it is needed to confirm this WhatsApp account is yours.";
      const v = await graph.verifyWhatsApp({ token, phoneNumberId, wabaId });
      if (!v.ok) return `Not saved — Meta did not confirm this account: ${v.message}`;
    }
  }
  if (group.id === "metaLeadAds" && changed("META_PAGE_ID", "META_PAGE_ACCESS_TOKEN") && after("META_PAGE_ID")) {
    const c = await routing.conflict(tenantId, { pageId: after("META_PAGE_ID") });
    if (c) return c;
    if (!after("META_PAGE_ACCESS_TOKEN")) return "Enter the Page access token too — it is needed to confirm this Page is yours.";
    const v = await graph.verifyPage({ token: after("META_PAGE_ACCESS_TOKEN"), pageId: after("META_PAGE_ID") });
    if (!v.ok) return `Not saved — Meta did not confirm this Page: ${v.message}`;
  }
  if (group.id === "leadApi" && set.LEAD_API_KEY) {
    const c = await routing.conflict(tenantId, { leadKey: set.LEAD_API_KEY });
    if (c) return c;
  }
  return null;
}

router.put("/:id", async (req, res) => {
  const group = C.groupFor(req.params.id); // null for platform-managed connectors when inside a workspace
  if (!group) return res.status(404).json({ success: false, message: "Unknown connector" });
  try {
    const p = C.plan(group, req.body?.values, req.body?.clear);
    const bad = Object.entries(p.errors);
    if (bad.length) return res.status(400).json({ success: false, message: `${labelOf(group, bad[0][0])}: ${bad[0][1]}`, errors: p.errors });
    if (!Object.keys(p.set).length && !p.del.length) return res.status(400).json({ success: false, message: "Nothing to save — change a value first." });
    const blocked = await groupCheck(group, p, req);
    if (blocked) return res.status(400).json({ success: false, message: blocked });

    const r = await C.save(group, p, req.user.username);
    // new manual credentials replace a one-click (platform app) connection
    if (group.id === "whatsapp" && "WHATSAPP_TOKEN" in p.set) await C.saveValues({}, { by: req.user.username, clear: ["WA_CONNECT_MODE"] });
    res.json({
      success: true, group: C.groupView(group), meta: C.meta(), restartRequired: r.restartRequired,
      envFile: { written: !!r.envFile?.written, unchanged: !!r.envFile?.unchanged, disabled: !!r.envFile?.disabled, error: r.envFile?.error || null },
    });
  } catch (e) {
    console.error(`connector save failed (${group.id}):`, e.message);
    res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Could not save this connector. Check the server log." });
  }
});

router.post("/maps/resolve", rateLimit({ windowMs: 60 * 1000, max: 30, key: (req) => `maps:${req.user.id}` }), async (req, res) => {
  try { res.json({ success: true, ...(await T.resolveMapsLocation(req.body?.input)) }); }
  catch (e) { res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Could not read that location." }); }
});

router.post("/:id/test", rateLimit({ windowMs: 60 * 1000, max: 20, key: (req) => `ctest:${req.user.id}` }), async (req, res) => {
  const group = C.groupFor(req.params.id); // null for platform-managed connectors when inside a workspace
  if (!group) return res.status(404).json({ success: false, message: "Unknown connector" });
  if (!group.test) return res.status(400).json({ success: false, message: "This connector has no automatic test." });
  // Values typed in the form but not saved yet win over saved ones; blank = use what is saved.
  const typed = {};
  for (const [k, raw] of Object.entries(req.body?.values || {})) {
    const f = group.fields.find((x) => x.key === k);
    if (!f || typeof raw !== "string" || !raw.trim()) continue;
    const n = C.normalize(f, raw);
    if (n.error) return res.json({ success: true, ok: false, message: `${f.label}: ${n.error}` });
    if (n.value) typed[k] = n.value;
  }
  const result = await T.runTest(group.id, (k) => (k in typed ? typed[k] : C.effective(k)));
  res.json({ success: true, ok: !!result.ok, message: result.message, warnings: result.warnings || [] });
});

module.exports = router;
