// Meta Embedded Signup — unified one-click flow for linking WhatsApp Manager
// (WABA + phone number) and Meta Ads Manager (Ad Account + Page + Lead Ads).
//
//   GET  /meta/embedded-config          returns { appId, configId, graphVersion, scope, whatsappConnected, adsConnected }
//   POST /meta/embedded-signup          { code, wabaId?, phoneNumberId? } connects WhatsApp (when ids provided)
//                                       and auto-connects Meta Ads Manager if accessible, or signals Step 2 / picker
//   POST /meta/embedded-signup/finish   { session, adAccountId?, pageId?, whatsappNumber? } completes multi-account selection
//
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
const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    if (!e.status || e.status >= 500)
      console.error(`meta/embedded-signup ${req.path} failed:`, e.message);
    res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Could not complete the Meta connection." });
  });

const ADS_SCOPE = "ads_management,ads_read,business_management,pages_show_list,pages_read_engagement,pages_manage_metadata,pages_manage_ads,leads_retrieval,instagram_basic";

const sessions = new Map();
const SESSION_TTL = 15 * 60 * 1000;
function sweep() { const now = Date.now(); for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k); }

function getSession(req, id) {
  sweep();
  const s = sessions.get(String(id || ""));
  if (!s || s.tenantId !== tenancy.currentTenant().id || s.userId !== req.user.id) {
    throw bad("This Meta session expired — please click Connect with Meta again.", 410);
  }
  return s;
}

async function connectWhatsApp({ tenant, user, ip, token, wabaId, phoneNumberId }) {
  const clash = await routing.conflict(tenant.id, { phoneNumberId, wabaId });
  if (clash) throw bad(clash, 409);

  const v = await graph.verifyWhatsApp({ token, phoneNumberId, wabaId });
  if (!v.ok) throw bad(v.message, 502);

  const sub = await graph.post(`${wabaId}/subscribed_apps`, token);
  if (!sub.ok) throw bad(`Could not subscribe to the WhatsApp account's messages: ${sub.error}`, 502);

  const warnings = [];
  const pin = String(crypto.randomInt(100000, 999999));
  const reg = await graph.post(`${phoneNumberId}/register`, token, { messaging_product: "whatsapp", pin });
  if (!reg.ok && !/already registered|already been registered/i.test(reg.error || "")) {
    warnings.push(`Phone registration: ${reg.error}. If messages do not send, open Meta Business Suite → WhatsApp Manager and finish the number's setup.`);
  }

  await C.saveValues({
    WHATSAPP_TOKEN: token,
    WABA_ID: wabaId,
    WA_PHONE_NUMBER_ID: phoneNumberId,
    WA_CONNECT_MODE: "embedded",
    ...(tenv.WA_VERIFY_TOKEN ? {} : { WA_VERIFY_TOKEN: require("../services/secretBox").randomToken(18) }),
  }, { by: user.username });

  const displayPhone = (v.phone?.display_phone_number || "").replace(/\D/g, "");
  await P().audit(user.email || user.username, "whatsapp.connect", {
    tenant,
    details: { mode: "embedded", phoneNumberId, wabaId, number: v.phone?.display_phone_number },
    ip,
  });
  return { whatsappConnected: true, whatsappNumber: displayPhone, warnings };
}

async function connectMetaAds({ tenant, user, ip, token, fbUser, acct, page, whatsappNumber, datasetId }) {
  const values = {};
  const warnings = [];

  if (page) {
    const clash = await routing.conflict(tenant.id, { pageId: page.id });
    if (clash) {
      warnings.push(clash);
    } else {
      values.META_PAGE_ID = page.id;
      if (page.accessToken) {
        const sub = await graph.post(`${page.id}/subscribed_apps`, page.accessToken, { subscribed_fields: "leadgen" });
        if (sub.ok) values.META_PAGE_ACCESS_TOKEN = page.accessToken;
        else warnings.push(`Lead Ads subscription: ${sub.error}`);
      }
    }
  }

  if (acct) {
    if (!tenant.features?.metaAds) {
      warnings.push("Meta Ads Manager is not included in your current plan.");
    } else {
      values.META_ADS_ACCESS_TOKEN = token;
      values.META_AD_ACCOUNT_ID = acct.id.startsWith("act_") ? acct.id : `act_${acct.accountId || acct.id}`;
      if (page?.instagram?.id) values.META_INSTAGRAM_ACTOR_ID = page.instagram.id;
      const wa = String(whatsappNumber || tenv.CTWA_WHATSAPP_NUMBER || "").replace(/\D/g, "");
      if (wa) values.CTWA_WHATSAPP_NUMBER = wa;

      // Auto-link Pixel / Dataset for Meta Conversions API (CAPI)
      let resolvedDatasetId = datasetId ? String(datasetId) : "";
      if (!resolvedDatasetId) {
        const ds = await graph.get(`${acct.id}/adspixels`, token, { fields: "id,name", limit: 10 });
        if (ds.ok && ds.data?.data?.length) resolvedDatasetId = String(ds.data.data[0].id);
      }
      if (resolvedDatasetId) {
        values.META_CAPI_DATASET_ID = resolvedDatasetId;
        values.META_CAPI_ACCESS_TOKEN = token;
      }
    }
  }

  if (!Object.keys(values).length) return { adsConnected: false, leadAdsConnected: false, capiConnected: false, warnings };

  let prev = {};
  try { prev = JSON.parse(tenv.META_CONNECT_INFO || "null") || {}; } catch { prev = {}; }
  values.META_CONNECT_INFO = JSON.stringify({
    ...prev,
    user: fbUser?.name || prev.user || "",
    userId: fbUser?.id || prev.userId || "",
    at: new Date().toISOString(),
    ...(acct ? { adAccount: acct.name, currency: acct.currency } : {}),
    ...(page ? { page: page.name, instagram: page.instagram ? page.instagram.username : prev.instagram || "" } : {}),
  });

  await C.saveValues(values, { by: user.username });
  await P().audit(user.email || user.username, "meta.connect", {
    tenant,
    details: { mode: "embedded", adAccount: acct?.id, page: page?.id, capi: !!values.META_CAPI_DATASET_ID },
    ip,
  });
  return {
    adsConnected: !!values.META_AD_ACCOUNT_ID,
    leadAdsConnected: !!(values.META_PAGE_ID && values.META_PAGE_ACCESS_TOKEN),
    capiConnected: !!(values.META_CAPI_DATASET_ID && values.META_CAPI_ACCESS_TOKEN),
    warnings,
  };
}

router.get("/meta/embedded-config", auth, requireAdmin, wrap(async (req, res) => {
  const m = tenancy.platform().meta;
  const appId = m?.appId || "";
  const configId = m?.configId || "";
  if (!appId || !configId) {
    throw bad("META_APP_ID and META_CONFIG_ID must be configured in the platform settings.");
  }
  const whatsappConnected = !!(tenv.WHATSAPP_TOKEN && tenv.WA_PHONE_NUMBER_ID);
  const adsConnected = !!((tenv.META_ADS_ACCESS_TOKEN || tenv.WHATSAPP_TOKEN) && tenv.META_AD_ACCOUNT_ID && tenv.META_PAGE_ID);
  const leadAdsConnected = !!(tenv.META_PAGE_ID && tenv.META_PAGE_ACCESS_TOKEN);
  const capiConnected = !!(tenv.META_CAPI_DATASET_ID && tenv.META_CAPI_ACCESS_TOKEN);
  res.json({
    appId,
    configId,
    graphVersion: m?.graphVersion || "v24.0",
    scope: ADS_SCOPE,
    whatsappConnected,
    adsConnected,
    leadAdsConnected,
    capiConnected,
  });
}));

router.post("/meta/embedded-signup", auth, requireAdmin, wrap(async (req, res) => {
  const code = String(req.body?.code || "").trim();
  const wabaId = String(req.body?.wabaId || "").replace(/\D/g, "");
  const phoneNumberId = String(req.body?.phoneNumberId || "").replace(/\D/g, "");
  if (!code) throw bad("Authorization code is required");

  const m = tenancy.platform().meta;
  const appId = m?.appId || "";
  const appSecret = m?.appSecret || "";
  if (!appId || !appSecret) throw bad("META_APP_ID and META_APP_SECRET must be configured in the platform settings.");

  const ex = await graph.get("oauth/access_token", null, { client_id: appId, client_secret: appSecret, code });
  if (!ex.ok || !ex.data?.access_token) {
    throw bad(ex.error || "Failed to exchange Meta authorization code", 502);
  }
  const token = ex.data.access_token;
  const t = tenancy.currentTenant();
  const warnings = [];

  let whatsappConnected = !!(tenv.WHATSAPP_TOKEN && tenv.WA_PHONE_NUMBER_ID);
  let whatsappNumber = String(tenv.CTWA_WHATSAPP_NUMBER || "").replace(/\D/g, "");

  if (wabaId && phoneNumberId) {
    const waRes = await connectWhatsApp({ tenant: t, user: req.user, ip: req.ip, token, wabaId, phoneNumberId });
    whatsappConnected = waRes.whatsappConnected;
    if (waRes.whatsappNumber) whatsappNumber = waRes.whatsappNumber;
    warnings.push(...waRes.warnings);
  }

  // Try exchanging for a long-lived token for Ads/Pages (business system-user tokens stay as-is if exchange fails)
  const ll = await graph.get("oauth/access_token", null, {
    grant_type: "fb_exchange_token",
    client_id: appId,
    client_secret: appSecret,
    fb_exchange_token: token,
  });
  const adsToken = (ll.ok && ll.data?.access_token) ? ll.data.access_token : token;

  const [me, accts, pages] = await Promise.all([
    graph.get("me", adsToken, { fields: "id,name" }),
    graph.get("me/adaccounts", adsToken, { fields: "id,account_id,name,currency,account_status,business{name}", limit: 100 }),
    graph.get("me/accounts", adsToken, { fields: "id,name,access_token,instagram_business_account{id,username}", limit: 100 }),
  ]);

  const adAccounts = (accts.ok ? accts.data?.data || [] : []).map((x) => ({
    id: x.id, accountId: x.account_id, name: x.name, currency: x.currency, status: x.account_status, business: x.business?.name || "",
  }));
  const pageList = (pages.ok ? pages.data?.data || [] : []).map((p) => ({
    id: p.id,
    name: p.name,
    accessToken: p.access_token,
    instagram: p.instagram_business_account ? { id: p.instagram_business_account.id, username: p.instagram_business_account.username || "" } : null,
  }));

  if (!adAccounts.length && !pageList.length) {
    return res.json({
      connected: true,
      whatsappConnected,
      adsConnected: false,
      needsAdsLogin: true,
      whatsappNumber,
      warnings,
    });
  }

  if (adAccounts.length <= 1 && pageList.length <= 1) {
    const adsRes = await connectMetaAds({
      tenant: t,
      user: req.user,
      ip: req.ip,
      token: adsToken,
      fbUser: me.ok ? me.data : null,
      acct: adAccounts[0] || null,
      page: pageList[0] || null,
      whatsappNumber,
    });
    warnings.push(...adsRes.warnings);
    return res.json({
      connected: true,
      whatsappConnected,
      adsConnected: adsRes.adsConnected,
      needsAdsLogin: false,
      needsSelection: false,
      whatsappNumber,
      warnings,
    });
  }

  sweep();
  const sessionId = crypto.randomBytes(18).toString("base64url");
  sessions.set(sessionId, {
    tenantId: t.id,
    userId: req.user.id,
    token: adsToken,
    user: me.ok ? me.data : { id: "", name: "" },
    adAccounts,
    pages: pageList,
    whatsappNumber,
    exp: Date.now() + SESSION_TTL,
  });

  res.json({
    connected: true,
    whatsappConnected,
    adsConnected: false,
    needsAdsLogin: false,
    needsSelection: true,
    session: sessionId,
    user: me.ok ? { id: me.data.id, name: me.data.name } : { id: "", name: "" },
    adAccounts,
    pages: pageList.map(({ accessToken, ...p }) => p),
    whatsappNumber,
    warnings,
  });
}));

router.post("/meta/embedded-signup/finish", auth, requireAdmin, wrap(async (req, res) => {
  const s = getSession(req, req.body?.session);
  const b = req.body || {};
  const acct = b.adAccountId ? s.adAccounts.find((x) => x.id === b.adAccountId || x.accountId === b.adAccountId) : null;
  if (b.adAccountId && !acct) throw bad("Choose one of your ad accounts.");
  const page = b.pageId ? s.pages.find((p) => p.id === b.pageId) : null;
  if (b.pageId && !page) throw bad("Choose one of your Pages.");
  if (!acct && !page) throw bad("Choose at least an ad account or a Page.");

  const adsRes = await connectMetaAds({
    tenant: tenancy.currentTenant(),
    user: req.user,
    ip: req.ip,
    token: s.token,
    fbUser: s.user,
    acct,
    page,
    whatsappNumber: b.whatsappNumber || s.whatsappNumber,
  });
  sessions.delete(String(b.session));
  res.json({ connected: true, adsConnected: adsRes.adsConnected, warnings: adsRes.warnings });
}));

module.exports = router;
