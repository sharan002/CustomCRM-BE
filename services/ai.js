const tenv = require("../config/tenantEnv"); // per-workspace connector values (SaaS)
const OpenAI = require("openai");
const env = require("../config/env");
const { getSettings } = require("./settings");

// One client per key/endpoint (each workspace may bring its own key). The endpoint is always passed explicitly so a
// workspace never inherits the platform's OPENAI_BASE_URL through the SDK's own process.env lookup.
const clients = new Map();
function getClient() {
  if (!env.hasOpenAI) {
    const e = new Error("AI is not configured. Add your OpenAI API key in Settings → Connectors.");
    e.status = 503;
    throw e;
  }
  const baseURL = tenv.OPENAI_BASE_URL || "https://api.openai.com/v1";
  const sig = `${env.openai.apiKey}|${baseURL}`;
  if (!clients.has(sig)) {
    if (clients.size > 200) clients.clear();
    clients.set(sig, new OpenAI({ apiKey: env.openai.apiKey, baseURL }));
  }
  return clients.get(sig);
}

async function model() {
  const s = await getSettings();
  return s.ai?.model || env.openai.model;
}

// messages: [{role, content}] — returns assistant text.
async function chat(messages, { temperature = 0.4, maxTokens = 700, json = false } = {}) {
  const c = getClient();
  const res = await c.chat.completions.create({
    model: await model(),
    messages,
    temperature,
    max_tokens: maxTokens,
    ...(json ? { response_format: { type: "json_object" } } : {}),
  });
  return (res.choices?.[0]?.message?.content || "").trim();
}

async function chatJson(messages, opts = {}) {
  const raw = await chat(messages, { ...opts, json: true });
  try { return JSON.parse(raw); } catch { return {}; }
}

// getClient / model are also used by services/aiCustomize.js (tool calling + JSON schema output).
module.exports = { chat, chatJson, getClient, model, isConfigured: () => env.hasOpenAI };
