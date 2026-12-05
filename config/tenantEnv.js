// Workspace-aware replacement for `process.env` when reading connector settings (WhatsApp, Meta, AI, …).
//
//   tenv.WHATSAPP_TOKEN
//
// Inside a workspace (every request, socket event and background job runs inside one):
//   • connector values come ONLY from that workspace's own database (Settings → Connectors). There is no fallback
//     to another workspace or to the server's .env — one company can never use another's WhatsApp or Meta account.
//   • platform-provided services come from the admin panel (falling back to .env): the public domain, file storage,
//     the shared AI key (only for plans that include AI), and the platform Meta app for one-click WhatsApp.
//   • PUBLIC_URL is the platform address + "/t/<workspace>", so links built from it reach the right workspace.
// Outside a workspace (boot, platform code): plain process.env.
const R = require("./connectorRegistry");

// Managed by the platform (admin panel / .env), never by a workspace.
const PLATFORM_KEYS = new Set(["MONGO_URI", "PUBLIC_URL", "CORS_ORIGINS", "ATTENDANCE_PUBLIC_URL", "USE_S3", "S3_BUCKET", "S3_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
// Set by the server for the workspace (not shown in the workspace's Connectors page).
const SERVER_KEYS = new Set(["ATTENDANCE_SECRET", "WA_CONNECT_MODE", "META_CONNECT_INFO"]);
const AI_KEYS = new Set(["OPENAI_API_KEY", "OPENAI_CHAT_MODEL", "OPENAI_BASE_URL"]);
const TENANT_KEYS = new Set(R.ALL_KEYS.filter((k) => !PLATFORM_KEYS.has(k)));
const HIDDEN_KEYS = new Set([...PLATFORM_KEYS, ...SERVER_KEYS]);

const tenancy = () => require("../services/tenancy");
const blank = (v) => (v === undefined || v === null || v === "" ? undefined : String(v));

function get(key) {
  const st = tenancy().store();
  const t = st?.tenant;
  if (!t) return process.env[key];
  const p = tenancy().platform();
  const cfg = st.config || {};

  switch (key) {
    case "PUBLIC_URL":
    case "ATTENDANCE_PUBLIC_URL":
      return p.publicUrl ? `${p.publicUrl}/t/${t.slug}` : undefined;
    case "USE_S3": return p.storage.enabled ? "true" : "false";
    case "S3_BUCKET": return blank(p.storage.bucket);
    case "S3_REGION": return blank(p.storage.region);
    case "AWS_ACCESS_KEY_ID": return blank(p.storage.accessKeyId);
    case "AWS_SECRET_ACCESS_KEY": return blank(p.storage.secretAccessKey);
    case "TIMEZONE": return blank(cfg.TIMEZONE) || p.timezone;
    case "DEFAULT_COUNTRY_CODE": return blank(cfg.DEFAULT_COUNTRY_CODE) || p.defaultCountryCode;
    // the internal WhatsApp → attendance hook is protected automatically with a per-workspace secret
    case "ATTENDANCE_SECRET": return blank(cfg.ATTENDANCE_SECRET) || require("../services/secretBox").derived("attendance", t.id);
    // WhatsApp connected with one click → the platform's Meta app signs its webhooks and owns media uploads
    case "META_APP_ID": return blank(cfg.META_APP_ID) || (cfg.WA_CONNECT_MODE === "embedded" ? blank(p.meta.appId) : undefined);
    case "META_APP_SECRET": return blank(cfg.META_APP_SECRET) || (cfg.WA_CONNECT_MODE === "embedded" ? blank(p.meta.appSecret) : undefined);
    default: break;
  }
  if (AI_KEYS.has(key)) {
    if (cfg.OPENAI_API_KEY) return blank(cfg[key]); // the workspace brings its own key
    const shared = t.features?.ai && tenancy().platformSettingsSync().aiSharing !== false;
    if (!shared) return undefined;
    return blank({ OPENAI_API_KEY: p.ai.apiKey, OPENAI_CHAT_MODEL: p.ai.model, OPENAI_BASE_URL: p.ai.baseUrl }[key]);
  }
  if (!TENANT_KEYS.has(key)) return process.env[key]; // not a connector setting (NODE_ENV, META_GRAPH_VERSION, …)
  return blank(cfg[key]);
}

const extras = { PLATFORM_KEYS, SERVER_KEYS, HIDDEN_KEYS, TENANT_KEYS, AI_KEYS, get };
const tenv = new Proxy({}, {
  get: (_t, k) => (typeof k !== "string" ? undefined : k in extras ? extras[k] : get(k)),
  has: (_t, k) => typeof k === "string" && get(k) !== undefined,
  set: () => { throw new Error("tenantEnv is read-only — save connector values through services/connectors"); },
});

module.exports = tenv;
