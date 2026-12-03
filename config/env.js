// Central place that reads process.env once. Every other module imports from here
// so the full list of supported variables lives in one file (and .env.example).
require("dotenv").config();

const bool = (v, d = false) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(String(v)));
const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

const env = {
  port: Number(process.env.PORT) || 4000,
  mongoUri: process.env.MONGO_URI || "",
  jwtSecret: process.env.JWT_SECRET || "",
  corsOrigins: list(process.env.CORS_ORIGINS || "http://localhost:5173"),
  publicUrl: (process.env.PUBLIC_URL || "").replace(/\/$/, ""),
  timezone: process.env.TIMEZONE || "Asia/Kolkata",
  defaultCountryCode: String(process.env.DEFAULT_COUNTRY_CODE || "91").replace(/\D/g, ""),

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

  openai: {
    apiKey: process.env.OPENAI_API_KEY || "",
    model: process.env.OPENAI_CHAT_MODEL || "gpt-4o-mini",
  },

  whatsapp: {
    token: (process.env.WHATSAPP_TOKEN || "").trim(),
    wabaId: (process.env.WABA_ID || "").trim(),
    phoneNumberId: (process.env.WA_PHONE_NUMBER_ID || "").trim(),
    verifyToken: process.env.WA_VERIFY_TOKEN || "",
    appSecret: process.env.META_APP_SECRET || "",
    graphVersion: process.env.META_GRAPH_VERSION || "v24.0",
  },

  meta: {
    pageId: (process.env.META_PAGE_ID || "").trim(),
    pageAccessToken: (process.env.META_PAGE_ACCESS_TOKEN || "").trim(),
  },

  leadApiKey: process.env.LEAD_API_KEY || "",
  s3: { enabled: bool(process.env.USE_S3), bucket: process.env.S3_BUCKET || "", region: process.env.S3_REGION || "" },
};

env.isProd = process.env.NODE_ENV === "production";
env.hasOpenAI = !!env.openai.apiKey;
env.hasWhatsApp = !!(env.whatsapp.token && env.whatsapp.phoneNumberId);

module.exports = env;
