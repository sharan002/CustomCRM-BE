// Central place that reads process.env. Every other module imports from here
// so the full list of supported variables lives in one file (and .env.example).
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const bool = (v, d = false) => (v === undefined || v === "" ? d : /^(1|true|yes|on)$/i.test(String(v)));
const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);

const env = {
  port: Number(process.env.PORT) || 7001,
  mongoUri: process.env.MONGO_URI || "",
  jwtSecret: process.env.JWT_SECRET || "",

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
};

// Connector-derived values are getters: they resolve per workspace (see config/tenantEnv.js), so a workspace only ever
// sees its own WhatsApp / Meta / S3 / AI credentials. For the legacy workspace they are exactly process.env, as before.
const tenv = () => require("./tenantEnv");
const plat = () => require("../services/tenancy").platform();
const inWorkspace = () => !!require("../services/tenancy").currentTenant();
const getters = {
  // workspace timezone (Settings → Connectors → Region) → platform default (admin panel) → TIMEZONE → Asia/Kolkata
  timezone: () => (inWorkspace() ? tenv().TIMEZONE : plat().timezone) || "Asia/Kolkata",
  // allowed front-end origins: CORS_ORIGINS + the CRM web address and extra origins from the admin panel
  corsOrigins: () => plat().corsOrigins,
  publicUrl: () => String((inWorkspace() ? tenv().PUBLIC_URL : plat().publicUrl) || "").replace(/\/$/, ""),
  defaultCountryCode: () => String(tenv().DEFAULT_COUNTRY_CODE || "91").replace(/\D/g, ""),
  leadApiKey: () => tenv().LEAD_API_KEY || "",
  openai: () => ({ apiKey: tenv().OPENAI_API_KEY || "", model: tenv().OPENAI_CHAT_MODEL || "gpt-4o-mini", baseUrl: tenv().OPENAI_BASE_URL || "" }),
  whatsapp: () => {
    const e = tenv();
    return {
      token: (e.WHATSAPP_TOKEN || "").trim(),
      wabaId: (e.WABA_ID || "").trim(),
      phoneNumberId: (e.WA_PHONE_NUMBER_ID || "").trim(),
      verifyToken: e.WA_VERIFY_TOKEN || "",
      appId: (e.META_APP_ID || "").trim(),
      configId: (e.META_CONFIG_ID || e.WHATSAPP_CONFIG_ID || "").trim(),
      appSecret: e.META_APP_SECRET || "",
      graphVersion: require("../services/tenancy").platform().meta.graphVersion || process.env.META_GRAPH_VERSION || "v24.0",
    };
  },
  meta: () => ({ pageId: (tenv().META_PAGE_ID || "").trim(), pageAccessToken: (tenv().META_PAGE_ACCESS_TOKEN || "").trim() }),
  s3: () => ({ enabled: bool(tenv().USE_S3), bucket: tenv().S3_BUCKET || "", region: tenv().S3_REGION || "" }),
  hasOpenAI: () => !!tenv().OPENAI_API_KEY,
  hasWhatsApp: () => !!((tenv().WHATSAPP_TOKEN || "").trim() && (tenv().WA_PHONE_NUMBER_ID || "").trim()),
};
for (const [k, fn] of Object.entries(getters)) Object.defineProperty(env, k, { get: fn, enumerable: true });

env.isProd = process.env.NODE_ENV === "production";
env.reload = () => {}; // values are read live (kept for compatibility)

module.exports = env;
