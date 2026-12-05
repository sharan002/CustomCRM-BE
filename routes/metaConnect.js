// Self-service Meta (Facebook / Instagram) connection for a workspace — no tokens to copy, no developer account.
//
//   GET  /meta-connect/status              what is connected (ad account, Page, Lead Ads, Pixel) + whether one-click is offered
//   POST /meta-connect/session             { code }  "Continue with Facebook" (through the platform's Meta app). The server
//                                          swaps the code for a long-lived token and lists the customer's ad accounts and
//                                          Pages, so they can pick from lists instead of pasting ids.
//   GET  /meta-connect/datasets            ?session&adAccountId  — Pixels / datasets of an ad account (for the Conversions API)
//   POST /meta-connect/finish              { session, adAccountId?, pageId?, leadAds?, useInstagram?, datasetId?, whatsappNumber? }
//                                          saves the choice: Meta Ads Manager (Click-to-WhatsApp), Lead Ads (the Page is
//                                          subscribed to the platform app's "leadgen" webhook) and the Conversions API.
//   POST /meta-connect/disconnect          { part: "ads" | "leadAds" | "capi" | "all" }
//
// Manual entry (own tokens) stays available in Connectors → Meta Ads Manager / Meta Lead Ads / Meta Conversions API.
const router = require("express").Router();
const crypto = require("crypto");
const { auth, requireAdmin } = require("../middleware/auth");
const tenancy = require("../services/tenancy");
const tenv = require("../config/tenantEnv");
const C = require("../services/connectors");
const routing = require("../services/routing");
const graph = require("../services/metaGraph");

const P = () => require("../models/platform");
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!e.status || e.status >= 500) console.error(`meta-connect ${req.path} failed:`, e.message);
  res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Could not complete the Meta connection." });
});

// Permissions asked for when the platform has no "Facebook Login for Business" configuration for ads.
const SCOPE = "ads_management,ads_read,business_management,pages_show_list,pages_read_engagement,pages_manage_metadata,pages_manage_ads,leads_retrieval,instagram_basic";

// Short-lived picker sessions (token + the lists shown to the user). Kept in memory for 15 minutes.
const sessions = new Map();
const SESSION_TTL = 15 * 60 * 1000;
function sweep() { const now = Date.now(); for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k); }
function sessionFor(req, id) {
  sweep();
  const s = sessions.get(String(id || ""));
  if (!s || s.tenantId !== tenancy.currentTenant().id || s.userId !== req.user.id) throw bad("This Facebook session expired — click “Continue with Facebook” again.", 410);
  return s;
}

const app = () => { const m = tenancy.platform().meta; return { ...m, available: !!(m.appId && m.appSecret) }; };
const info = () => { try { return JSON.parse(tenv.META_CONNECT_INFO || "null"); } catch { return null; } };

function status() {
  const t = tenancy.currentTenant();
  const a = app();
  const adAccountId = tenv.META_AD_ACCOUNT_ID || "";
  return {
    available: a.available, appId: a.available ? a.appId : "", configId: a.available ? a.adsConfigId : "", scope: SCOPE, graphVersion: a.graphVersion,
    metaAdsInPlan: !!t.features?.metaAds,
    connectedWith: info(),
    ads: { connected: !!((tenv.META_ADS_ACCESS_TOKEN || tenv.WHATSAPP_TOKEN) && adAccountId && tenv.META_PAGE_ID), adAccountId, pageId: tenv.META_PAGE_ID || "", whatsappNumber: tenv.CTWA_WHATSAPP_NUMBER || "", instagramId: tenv.META_INSTAGRAM_ACTOR_ID || "" },
    leadAds: { connected: !!(tenv.META_PAGE_ID && tenv.META_PAGE_ACCESS_TOKEN), pageId: tenv.META_PAGE_ID || "" },
    capi: { connected: !!(tenv.META_CAPI_DATASET_ID && tenv.META_CAPI_ACCESS_TOKEN), datasetId: tenv.META_CAPI_DATASET_ID || "" },
  };
}

router.get("/meta-connect/status", auth, requireAdmin, wrap(async (req, res) => res.json({ success: true, ...status() })));

router.post("/meta-connect/session", auth, requireAdmin, wrap(async (req, res) => {
  const a = app();
  if (!a.available) throw bad("One-click Meta connection is not set up on this platform yet. Enter the details manually, or contact support.", 503);
  const code = String(req.body?.code || "").trim();
  if (!code) throw bad("Facebook did not return an authorisation code. Please try again.");

  const ex = await graph.get("oauth/access_token", null, { client_id: a.appId, client_secret: a.appSecret, code, redirect_uri: "" });
  if (!ex.ok || !ex.data?.access_token) throw bad(`Facebook did not accept the login: ${ex.error || "no token returned"}`, 502);
  let token = ex.data.access_token;
  // user tokens are swapped for a long-lived one (~60 days); business system-user tokens do not expire and stay as they are
  const ll = await graph.get("oauth/access_token", null, { grant_type: "fb_exchange_token", client_id: a.appId, client_secret: a.appSecret, fb_exchange_token: token });
  if (ll.ok && ll.data?.access_token) token = ll.data.access_token;

  const [me, accts, pages] = await Promise.all([
    graph.get("me", token, { fields: "id,name" }),
    graph.get("me/adaccounts", token, { fields: "id,account_id,name,currency,account_status,business{name}", limit: 100 }),
    graph.get("me/accounts", token, { fields: "id,name,access_token,instagram_business_account{id,username},tasks", limit: 100 }),
  ]);
  if (!me.ok) throw bad(`Facebook: ${graph.hint(me)}`, 502);
  const adAccounts = (accts.ok ? accts.data?.data || [] : []).map((x) => ({ id: x.id, accountId: x.account_id, name: x.name, currency: x.currency, status: x.account_status, business: x.business?.name || "" }));
  const pageList = (pages.ok ? pages.data?.data || [] : []).map((p) => ({ id: p.id, name: p.name, accessToken: p.access_token, instagram: p.instagram_business_account ? { id: p.instagram_business_account.id, username: p.instagram_business_account.username || "" } : null }));
  if (!adAccounts.length && !pageList.length) throw bad("This Facebook account has no ad accounts or Pages we can use. Make sure you allowed access to them in the Facebook window.");

  sweep();
  const id = crypto.randomBytes(18).toString("base64url");
  sessions.set(id, { tenantId: tenancy.currentTenant().id, userId: req.user.id, token, user: me.data, adAccounts, pages: pageList, exp: Date.now() + SESSION_TTL });
  res.json({
    success: true, session: id, user: { id: me.data.id, name: me.data.name },
    adAccounts, pages: pageList.map(({ accessToken, ...p }) => p), // page tokens never leave the server
    warnings: [!accts.ok ? `Ad accounts: ${accts.error}` : "", !pages.ok ? `Pages: ${pages.error}` : ""].filter(Boolean),
  });
}));

router.get("/meta-connect/datasets", auth, requireAdmin, wrap(async (req, res) => {
  const s = sessionFor(req, req.query.session);
  const acct = s.adAccounts.find((x) => x.id === req.query.adAccountId || x.accountId === req.query.adAccountId);
  if (!acct) throw bad("Choose one of your ad accounts.");
  const r = await graph.get(`${acct.id}/adspixels`, s.token, { fields: "id,name", limit: 100 });
  res.json({ success: true, datasets: r.ok ? (r.data?.data || []).map((d) => ({ id: d.id, name: d.name })) : [], error: r.ok ? "" : r.error });
}));

router.post("/meta-connect/finish", auth, requireAdmin, wrap(async (req, res) => {
  const t = tenancy.currentTenant();
  const s = sessionFor(req, req.body?.session);
  const b = req.body || {};
  const values = {};
  const done = [];

  const acct = b.adAccountId ? s.adAccounts.find((x) => x.id === b.adAccountId || x.accountId === b.adAccountId) : null;
  if (b.adAccountId && !acct) throw bad("Choose one of your ad accounts.");
  const page = b.pageId ? s.pages.find((p) => p.id === b.pageId) : null;
  if (b.pageId && !page) throw bad("Choose one of your Pages.");
  if (acct && !t.features?.metaAds) throw bad("Meta Ads Manager is not included in your plan — upgrade to use it.", 403);
  if (b.leadAds && !page) throw bad("Choose the Facebook Page whose lead forms should come into the CRM.");
  if (b.datasetId && !acct) throw bad("Choose the ad account the Pixel belongs to.");

  if (page) {
    const clash = await routing.conflict(t.id, { pageId: page.id });
    if (clash) throw bad(clash, 409);
    values.META_PAGE_ID = page.id;
  }
  if (acct) {
    values.META_ADS_ACCESS_TOKEN = s.token;
    values.META_AD_ACCOUNT_ID = acct.id.startsWith("act_") ? acct.id : `act_${acct.accountId || acct.id}`;
    if (b.useInstagram && page?.instagram?.id) values.META_INSTAGRAM_ACTOR_ID = page.instagram.id;
    const wa = String(b.whatsappNumber || "").replace(/\D/g, "");
    if (wa) values.CTWA_WHATSAPP_NUMBER = wa;
    done.push(`ad account “${acct.name}”`);
  }
  if (b.leadAds && page) {
    // deliver this Page's lead-form submissions to the platform app → the shared webhook → this workspace
    const sub = await graph.post(`${page.id}/subscribed_apps`, page.accessToken, { subscribed_fields: "leadgen" });
    if (!sub.ok) throw bad(`Could not subscribe the Page to lead forms: ${sub.error}`, 502);
    values.META_PAGE_ACCESS_TOKEN = page.accessToken;
    done.push(`lead forms of “${page.name}”`);
  }
  if (b.datasetId) {
    const ds = await graph.get(`${acct.id}/adspixels`, s.token, { fields: "id,name", limit: 100 });
    if (ds.ok && !(ds.data?.data || []).some((d) => String(d.id) === String(b.datasetId))) throw bad("That Pixel does not belong to the chosen ad account.");
    values.META_CAPI_DATASET_ID = String(b.datasetId);
    values.META_CAPI_ACCESS_TOKEN = s.token;
    done.push("Conversions API");
  }
  if (!Object.keys(values).length) throw bad("Choose at least an ad account or a Page.");

  const prev = info() || {};
  values.META_CONNECT_INFO = JSON.stringify({
    ...prev, user: s.user.name, userId: s.user.id, at: new Date().toISOString(),
    ...(acct ? { adAccount: acct.name, currency: acct.currency } : {}), ...(page ? { page: page.name, instagram: b.useInstagram && page.instagram ? page.instagram.username : prev.instagram || "" } : {}),
  });
  await C.saveValues(values, { by: req.user.username });
  sessions.delete(String(b.session));
  await P().audit(req.user.email || req.user.username, "meta.connect", { tenant: t, details: { adAccount: acct?.id, page: page?.id, leadAds: !!b.leadAds, capi: !!b.datasetId }, ip: req.ip });
  console.log(`📣 Workspace ${t.slug} connected Meta: ${done.join(", ")}`);
  res.json({ success: true, message: `Connected: ${done.join(", ") || "Facebook Page"}.`, ...status() });
}));

router.post("/meta-connect/disconnect", auth, requireAdmin, wrap(async (req, res) => {
  const t = tenancy.currentTenant();
  const part = ["ads", "leadAds", "capi", "all"].includes(req.body?.part) ? req.body.part : "all";
  const clear = [];
  if (part === "ads" || part === "all") clear.push("META_ADS_ACCESS_TOKEN", "META_AD_ACCOUNT_ID", "META_INSTAGRAM_ACTOR_ID", "CTWA_WHATSAPP_NUMBER");
  if (part === "leadAds" || part === "all") {
    if (tenv.META_PAGE_ID && tenv.META_PAGE_ACCESS_TOKEN) await graph.call("DELETE", `${tenv.META_PAGE_ID}/subscribed_apps`, { token: tenv.META_PAGE_ACCESS_TOKEN }).catch(() => {});
    clear.push("META_PAGE_ACCESS_TOKEN");
  }
  if (part === "capi" || part === "all") clear.push("META_CAPI_DATASET_ID", "META_CAPI_ACCESS_TOKEN");
  if (part === "all") clear.push("META_PAGE_ID", "META_CONNECT_INFO");
  await C.saveValues({}, { by: req.user.username, clear });
  await P().audit(req.user.email || req.user.username, "meta.disconnect", { tenant: t, details: { part }, ip: req.ip });
  res.json({ success: true, ...status() });
}));

module.exports = router;
