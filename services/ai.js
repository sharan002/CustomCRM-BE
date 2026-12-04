const OpenAI = require("openai");
const env = require("../config/env");
const { getSettings } = require("./settings");

let client = null;
let clientSig = "";
function getClient() {
  if (!env.hasOpenAI) {
    const e = new Error("AI is not configured. Add your OpenAI API key in Settings → Connectors.");
    e.status = 503;
    throw e;
  }
  // Rebuilt when the key / endpoint changes so a key pasted in Settings → Connectors works immediately.
  const sig = `${env.openai.apiKey}|${process.env.OPENAI_BASE_URL || ""}`;
  if (!client || sig !== clientSig) { client = new OpenAI({ apiKey: env.openai.apiKey }); clientSig = sig; }
  return client;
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

module.exports = { chat, chatJson, isConfigured: () => env.hasOpenAI };
