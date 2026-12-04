// Central place that reads process.env. Every other module imports from here
// so the full list of supported variables lives in one file (and .env.example).
require("dotenv").config();

const bool = (v, d = false) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(String(v)));
const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

const env = {
  port: Number(process.env.PORT) || 4000,
  mongoUri: process.env.MONGO_URI || "",
  jwtSecret: process.env.JWT_SECRET || "",
  timezone: process.env.TIMEZONE || "Asia/Kolkata",

  admin: {
    username: process.env.ADMIN_USERNAME || "admin",
    email: (process.env.ADMIN_EMAIL || "admin@example.com").toLowerCase(),
    password: process.env.ADMIN_PASSWORD || "",
    phone: String(process.env.ADMIN_PHONE || "").replace(/\D/g, ""),
  },

  brand: {
    name: process.env.COMPANY_NAME || "My Company",
    currency: process.env.CURRENCY || "INR",
    currencySymbol: process.env.CURRENCY_SYMBOL || "₹",
  },

  // Nested objects below are (re)filled by readLive() so they can change while the server runs.
  openai: {},
  whatsapp: {},
  meta: {},
  s3: {},
};

// Everything that can be changed at runtime from Settings → Connectors (no restart needed).
// Mutates the SAME object (and the same nested objects) so modules holding a reference to `env` always see fresh values.
function readLive() {
  env.corsOrigins = list(process.env.CORS_ORIGINS || "http://localhost:5173");
  env.publicUrl = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
  env.defaultCountryCode = String(process.env.DEFAULT_COUNTRY_CODE || "91").replace(/\D/g, "");
  env.leadApiKey = process.env.LEAD_API_KEY || "";

  Object.assign(env.openai, {
    apiKey: process.env.OPENAI_API_KEY || "",
    model: process.env.OPENAI_CHAT_MODEL || "gpt-4o-mini",
  });
  Object.assign(env.whatsapp, {
    token: (process.env.WHATSAPP_TOKEN || "").trim(),
    wabaId: (process.env.WABA_ID || "").trim(),
    phoneNumberId: (process.env.WA_PHONE_NUMBER_ID || "").trim(),
    verifyToken: process.env.WA_VERIFY_TOKEN || "",
    appSecret: process.env.META_APP_SECRET || "",
    graphVersion: process.env.META_GRAPH_VERSION || "v24.0",
  });
  Object.assign(env.meta, {
    pageId: (process.env.META_PAGE_ID || "").trim(),
    pageAccessToken: (process.env.META_PAGE_ACCESS_TOKEN || "").trim(),
  });
  Object.assign(env.s3, { enabled: bool(process.env.USE_S3), bucket: process.env.S3_BUCKET || "", region: process.env.S3_REGION || "" });

  env.hasOpenAI = !!env.openai.apiKey;
  env.hasWhatsApp = !!(env.whatsapp.token && env.whatsapp.phoneNumberId);
}

readLive();
env.isProd = process.env.NODE_ENV === "production";
env.reload = readLive;

module.exports = env;
