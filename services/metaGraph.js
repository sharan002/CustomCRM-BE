// Small Meta Graph API client for connecting accounts (ownership checks, one-click WhatsApp signup).
// META_GRAPH_BASE can point at a mock server in tests (default https://graph.facebook.com).
const axios = require("axios");
const tenancy = require("./tenancy");

const http = axios.create({ timeout: 15000, validateStatus: () => true });
const base = () => `${(process.env.META_GRAPH_BASE || "https://graph.facebook.com").replace(/\/+$/, "")}/${tenancy.platform().meta.graphVersion || process.env.META_GRAPH_VERSION || "v24.0"}`;

async function call(method, path, { token, params, data } = {}) {
  let r;
  try {
    r = await http.request({ method, url: `${base()}/${String(path).replace(/^\/+/, "")}`, params, data, headers: token ? { Authorization: `Bearer ${String(token).trim()}` } : {} });
  } catch (e) {
    return { ok: false, error: e.code === "ECONNABORTED" ? "Timed out reaching Meta" : `Could not reach Meta (${e.code || e.message})` };
  }
  if (r.status >= 200 && r.status < 300) return { ok: true, data: r.data };
  const m = r.data?.error || {};
  return { ok: false, status: r.status, code: m.code, error: m.error_user_msg || m.message || `Meta returned HTTP ${r.status}` };
}
const get = (path, token, params) => call("GET", path, { token, params });
const post = (path, token, data, params) => call("POST", path, { token, data, params });

const hint = (r) => (r.code === 190 ? `${r.error} — the token is invalid or expired.` : /does not exist|unsupported get request|missing permissions/i.test(r.error || "") ? `${r.error} — check the ID, and that this token has access to it.` : r.error);

// Proves the token really controls these IDs before they are used to route webhooks to a workspace.
async function verifyWhatsApp({ token, phoneNumberId, wabaId }) {
  const out = {};
  if (phoneNumberId) {
    const r = await get(phoneNumberId, token, { fields: "display_phone_number,verified_name,quality_rating" });
    if (!r.ok) return { ok: false, message: `Phone number ID: ${hint(r)}` };
    out.phone = r.data;
  }
  if (wabaId) {
    const r = await get(wabaId, token, { fields: "name" });
    if (!r.ok) return { ok: false, message: `WhatsApp Business Account ID: ${hint(r)}` };
    out.waba = r.data;
  }
  return { ok: true, ...out };
}

async function verifyPage({ token, pageId }) {
  const r = await get(pageId, token, { fields: "id,name" });
  if (!r.ok) return { ok: false, message: `Facebook Page: ${hint(r)}` };
  if (r.data?.id && String(r.data.id) !== String(pageId)) return { ok: false, message: "That page token belongs to a different Page." };
  return { ok: true, page: r.data };
}

module.exports = { call, get, post, hint, verifyWhatsApp, verifyPage, base };
