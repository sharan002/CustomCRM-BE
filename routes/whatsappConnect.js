// Self-service WhatsApp connection for a workspace — no code, no server access.
//
//   GET  /whatsapp-connect/status       connected? which number? how? + the webhook address and verify token
//   POST /whatsapp-connect/embedded     one click: "Continue with Facebook" (Meta Embedded Signup through the platform's
//                                       Meta app). The browser sends Meta's code + the chosen WABA / phone number id;
//                                       the server swaps the code for a token, checks ownership, subscribes the
//                                       platform app to the account's webhooks and registers the number.
//   POST /whatsapp-connect/disconnect   remove the connection from this workspace
//
// Manual connection (the workspace's own Meta app) stays in Settings → Connectors → WhatsApp.
const router = require("express").Router();
const crypto = require("crypto");
const { auth, requireAdmin } = require("../middleware/auth");
const tenancy = require("../services/tenancy");
const tenv = require("../config/tenantEnv");
const C = require("../services/connectors");
const routing = require("../services/routing");
const graph = require("../services/metaGraph");

const P = () => require("../models/platform");
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!e.status || e.status >= 500) console.error(`whatsapp-connect ${req.path} failed:`, e.message);
  res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Could not complete the WhatsApp connection." });
});
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

function platformApp() {
  const m = tenancy.platform().meta;
  return { ...m, embeddedAvailable: !!(m.appId && m.appSecret && m.configId) };
}

async function status() {
  const t = tenancy.currentTenant();
  const token = tenv.WHATSAPP_TOKEN, phoneNumberId = tenv.WA_PHONE_NUMBER_ID, wabaId = tenv.WABA_ID;
  const mode = tenv.WA_CONNECT_MODE === "embedded" ? "embedded" : token ? "manual" : "";
  let phone = null, problem = "";
  if (token && phoneNumberId) {
    const r = await graph.get(phoneNumberId, token, { fields: "display_phone_number,verified_name,quality_rating,code_verification_status" });
    if (r.ok) phone = r.data; else problem = graph.hint(r);
  }
  const app = platformApp();
  const base = tenancy.platform().publicUrl;
  return {
    connected: !!(token && phoneNumberId), mode, phoneNumberId: phoneNumberId || "", wabaId: wabaId || "", phone, problem,
    embedded: { available: app.embeddedAvailable, appId: app.embeddedAvailable ? app.appId : "", configId: app.embeddedAvailable ? app.configId : "", graphVersion: app.graphVersion },
    webhook: { url: `${base}/webhooks/meta`, workspaceUrl: `${base}/t/${t.slug}/webhooks/meta`, verifyToken: tenv.WA_VERIFY_TOKEN || "" },
    needsAppSecret: mode === "manual" && !C.effective("META_APP_SECRET"),
  };
}

router.get("/whatsapp-connect/status", auth, requireAdmin, wrap(async (req, res) => res.json({ success: true, ...(await status()) })));

router.post("/whatsapp-connect/embedded", auth, requireAdmin, wrap(async (req, res) => {
  const app = platformApp();
  if (!app.embeddedAvailable) throw bad("One-click WhatsApp is not set up on this platform yet. Use “Connect manually” or contact support.", 503);
  const code = String(req.body?.code || "").trim();
  const wabaId = String(req.body?.wabaId || "").replace(/\D/g, "");
  const phoneNumberId = String(req.body?.phoneNumberId || "").replace(/\D/g, "");
  if (!code) throw bad("Facebook did not return an authorisation code. Please try again.");
  if (!wabaId || !phoneNumberId) throw bad("Choose a WhatsApp Business Account and a phone number in the Facebook window.");
  const t = tenancy.currentTenant();

  const clash = await routing.conflict(t.id, { phoneNumberId, wabaId });
  if (clash) throw bad(clash, 409);

  // 1) code → business token (for this customer's WhatsApp account, through the platform's app)
  const ex = await graph.get("oauth/access_token", null, { client_id: app.appId, client_secret: app.appSecret, code });
  if (!ex.ok || !ex.data?.access_token) throw bad(`Facebook did not accept the sign-up: ${ex.error || "no token returned"}`, 502);
  const token = ex.data.access_token;

  // 2) the token must really reach this number and account
  const v = await graph.verifyWhatsApp({ token, phoneNumberId, wabaId });
  if (!v.ok) throw bad(v.message, 502);

  // 3) deliver this account's webhooks (messages, template updates) to the platform app → our shared webhook
  const sub = await graph.post(`${wabaId}/subscribed_apps`, token);
  if (!sub.ok) throw bad(`Could not subscribe to the account's messages: ${sub.error}`, 502);

  // 4) register the number for the Cloud API (a number that is already registered answers with an error we can ignore)
  const warnings = [];
  const pin = String(crypto.randomInt(100000, 999999));
  const reg = await graph.post(`${phoneNumberId}/register`, token, { messaging_product: "whatsapp", pin });
  if (!reg.ok && !/already registered|already been registered/i.test(reg.error || "")) warnings.push(`Phone registration: ${reg.error}. If messages do not send, open Meta Business Suite → WhatsApp Manager and finish the number's setup.`);

  await C.saveValues({
    WHATSAPP_TOKEN: token, WABA_ID: wabaId, WA_PHONE_NUMBER_ID: phoneNumberId, WA_CONNECT_MODE: "embedded",
    ...(tenv.WA_VERIFY_TOKEN ? {} : { WA_VERIFY_TOKEN: require("../services/secretBox").randomToken(18) }),
  }, { by: req.user.username });
  await P().audit(req.user.email || req.user.username, "whatsapp.connect", { tenant: t, details: { mode: "embedded", phoneNumberId, wabaId, number: v.phone?.display_phone_number }, ip: req.ip });
  console.log(`📱 Workspace ${t.slug} connected WhatsApp ${v.phone?.display_phone_number || phoneNumberId} (one-click)`);
  res.json({ success: true, warnings, ...(await status()) });
}));

router.post("/whatsapp-connect/disconnect", auth, requireAdmin, wrap(async (req, res) => {
  const t = tenancy.currentTenant();
  if (tenv.WA_CONNECT_MODE === "embedded" && tenv.WABA_ID && tenv.WHATSAPP_TOKEN) {
    await graph.call("DELETE", `${tenv.WABA_ID}/subscribed_apps`, { token: tenv.WHATSAPP_TOKEN }).catch(() => {}); // best effort
  }
  await C.saveValues({}, { by: req.user.username, clear: ["WHATSAPP_TOKEN", "WABA_ID", "WA_PHONE_NUMBER_ID", "WA_CONNECT_MODE"] });
  await P().audit(req.user.email || req.user.username, "whatsapp.disconnect", { tenant: t, ip: req.ip });
  res.json({ success: true, ...(await status()) });
}));

module.exports = router;
