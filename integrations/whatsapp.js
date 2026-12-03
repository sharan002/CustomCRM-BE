// Thin WhatsApp Cloud API client (outbound). Inbound handling lives in services/inbound.js.
const env = require("../config/env");
const { sendTemplateMessage } = require("../connectors/whatsapp/graph");

const base = () => `https://graph.facebook.com/${env.whatsapp.graphVersion}`;
const isConfigured = () => !!(env.whatsapp.token && env.whatsapp.phoneNumberId);

async function post(payload) {
  if (!isConfigured()) {
    const e = new Error("WhatsApp is not configured (WHATSAPP_TOKEN / WA_PHONE_NUMBER_ID).");
    e.status = 503;
    throw e;
  }
  const res = await fetch(`${base()}/${env.whatsapp.phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.whatsapp.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...payload }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(body?.error?.error_user_msg || body?.error?.message || `WhatsApp API error (${res.status})`);
    e.status = res.status >= 400 && res.status < 500 ? res.status : 502;
    e.code = body?.error?.code;
    throw e;
  }
  return body;
}

const clean = (to) => String(to || "").replace(/\D/g, "");

// Free-form text — only delivered inside the 24h customer-service window.
const sendText = (to, text) => post({ to: clean(to), type: "text", text: { body: String(text).slice(0, 4000), preview_url: true } });

const sendDocument = (to, link, filename, caption = "") =>
  post({ to: clean(to), type: "document", document: { link, filename, ...(caption ? { caption } : {}) } });

const sendTemplate = (to, templateName, language = "en", components = []) =>
  sendTemplateMessage({ to: clean(to), templateName, language, components });

// Tries text first; if the 24h window is closed (code 131047) and a template is supplied, falls back to it.
async function sendSmart(to, text, fallbackTemplate) {
  try {
    return { channel: "text", result: await sendText(to, text) };
  } catch (e) {
    if (e.code === 131047 && fallbackTemplate?.name) {
      return { channel: "template", result: await sendTemplate(to, fallbackTemplate.name, fallbackTemplate.language || "en", fallbackTemplate.components || []) };
    }
    throw e;
  }
}

module.exports = { isConfigured, sendText, sendDocument, sendTemplate, sendSmart };
