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

const DEFAULT_CORS = "http://localhost:5173";
const labelOf = (group, key) => group.fields.find((f) => f.key === key)?.label || key;

router.get("/", (req, res) => res.json({ success: true, groups: C.catalog(), meta: C.meta() }));

// Cross-field rules that a single-field validator cannot express.
async function groupCheck(group, { set, del }, req) {
  const after = (k) => (k in set ? set[k] : del.includes(k) ? "" : C.effective(k));

  if (group.id === "database") {
    if (del.includes("MONGO_URI")) return "The database connection string cannot be removed.";
    if (set.MONGO_URI) {
      const t = await T.runTest("database", (k) => (k in set ? set[k] : C.effective(k)));
      if (!t.ok) return `Not saved — the connection test failed: ${t.message}`;
    }
  }
  if (group.id === "general" && ("CORS_ORIGINS" in set || del.includes("CORS_ORIGINS"))) {
    const list = (set.CORS_ORIGINS || DEFAULT_CORS).split(",").map((s) => s.trim());
    const origin = req.get("origin");
    if (origin && !list.includes("*") && !list.includes(origin)) return `Not saved — that would lock you out. This CRM is open at ${origin}, so it must be in the list.`;
  }
  if (group.id === "attendance" && ("OFFICE_LAT" in set || "OFFICE_LNG" in set || del.includes("OFFICE_LAT") || del.includes("OFFICE_LNG"))) {
    if (!!after("OFFICE_LAT") !== !!after("OFFICE_LNG")) return "Set both the office latitude and longitude (or clear both).";
  }
  if (group.id === "storage" && set.USE_S3 === "true" && !after("S3_BUCKET")) return "Enter the bucket name before enabling S3 uploads.";
  return null;
}

router.put("/:id", async (req, res) => {
  const group = R.getGroup(req.params.id);
  if (!group) return res.status(404).json({ success: false, message: "Unknown connector" });
  try {
    const p = C.plan(group, req.body?.values, req.body?.clear);
    const bad = Object.entries(p.errors);
    if (bad.length) return res.status(400).json({ success: false, message: `${labelOf(group, bad[0][0])}: ${bad[0][1]}`, errors: p.errors });
    if (!Object.keys(p.set).length && !p.del.length) return res.status(400).json({ success: false, message: "Nothing to save — change a value first." });
    const blocked = await groupCheck(group, p, req);
    if (blocked) return res.status(400).json({ success: false, message: blocked });

    const r = await C.save(group, p, req.user.username);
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
  const group = R.getGroup(req.params.id);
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
