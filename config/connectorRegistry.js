// Catalog of everything an admin can configure from Settings → Connectors.
//
// This file is the single source of truth: the API validates against it and the front-end renders its
// forms from it, so adding a new connector or field here makes it appear in the UI with no front-end code.
//
// field: {
//   key        environment variable name (also the key stored in MongoDB / written to .env)
//   label, help, placeholder
//   type       text | secret | url | number | boolean | select | weekdays
//   secret     value is never sent back to the browser (shown masked) and is encrypted in MongoDB
//   required   needed for the connector to count as "Connected"
//   restart    takes effect only after the backend restarts (captured at boot)
//   advanced   hidden behind "Advanced" in the UI
//   generate   offer a "Generate" button that creates a random value ("token" | "hex")
//   validate   (value) => error string | null      (value is already trimmed and non-empty)
// }
// group.bootstrap  → values must live in .env (needed before the database is reachable); never stored in MongoDB.

const err = (m) => m;
const isHttpUrl = (v) => { try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; } };

const v = {
  url: (x) => (isHttpUrl(x) ? null : err("Must be a full URL starting with http:// or https://")),
  digits: (x) => (/^\d{5,25}$/.test(x) ? null : err("Should be the numeric ID only (digits)")),
  adAccount: (x) => (/^(act_)?\d{5,25}$/.test(x) ? null : err("Should look like 1234567890 or act_1234567890")),
  mongo: (x) => (/^mongodb(\+srv)?:\/\/.+/i.test(x) ? null : err("Must start with mongodb:// or mongodb+srv://")),
  apiVersion: (x) => (/^v\d{1,2}\.\d$/.test(x) ? null : err("Should look like v21.0")),
  timezone: (x) => { try { new Intl.DateTimeFormat("en", { timeZone: x }); return null; } catch { return err("Unknown timezone — use an IANA name like Asia/Kolkata or America/New_York"); } },
  countryCode: (x) => (/^\d{1,4}$/.test(x) ? null : err("Digits only, without + (e.g. 91, 1, 44)")),
  lat: (x) => (Number.isFinite(Number(x)) && Math.abs(Number(x)) <= 90 ? null : err("Latitude must be a number between -90 and 90")),
  lng: (x) => (Number.isFinite(Number(x)) && Math.abs(Number(x)) <= 180 ? null : err("Longitude must be a number between -180 and 180")),
  posNumber: (max) => (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 && Number(x) <= max ? null : err(`Must be a number between 0 and ${max}`)),
  bucket: (x) => (/^[a-z0-9][a-z0-9.\-]{1,61}[a-z0-9]$/.test(x) ? null : err("Not a valid S3 bucket name (lowercase letters, numbers, dots, hyphens)")),
  region: (x) => (/^[a-z]{2}(-[a-z]+)+-\d$/.test(x) ? null : err("Should look like ap-south-1 or us-east-1")),
  origins: (x) => {
    for (const o of x.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (o === "*") continue;
      if (!isHttpUrl(o) || new URL(o).pathname !== "/" ) return err(`"${o}" is not a valid origin — use https://crm.example.com (no path)`);
    }
    return null;
  },
  weekdays: (x) => (x === "none" || /^[0-6](,[0-6])*$/.test(x) ? null : err("Weekday numbers 0-6 separated by commas, or 'none'")),
  minLen: (n) => (x) => (x.length >= n ? null : err(`Must be at least ${n} characters`)),
  waTemplate: (x) => (/^[a-z0-9_]{1,512}$/.test(x) ? null : err("Template names use lowercase letters, numbers and underscores")),
  lang: (x) => (/^[a-z]{2,3}(_[A-Z]{2})?$/.test(x) ? null : err("Should look like en or en_US")),
};

const GROUPS = [
  {
    id: "database",
    title: "Database (MongoDB)",
    description: "Where all CRM data lives. Paste your MongoDB Atlas (or self-hosted) connection string.",
    icon: "Layers",
    bootstrap: true,
    docsUrl: "https://www.mongodb.com/docs/atlas/driver-connection/",
    fields: [
      { key: "MONGO_URI", label: "Connection string", type: "secret", secret: true, required: true, restart: true,
        placeholder: "mongodb+srv://user:password@cluster0.xxxxx.mongodb.net/my_crm?retryWrites=true&w=majority",
        help: "Atlas → Database → Connect → Drivers → copy the string and replace <password>. IMPORTANT: put your database name right after the host, before the “?” (…mongodb.net/my_crm?retryWrites=true). Without it MongoDB silently uses a database called “test”. The string is tested before it is saved and applies after the backend restarts.",
        validate: v.mongo },
    ],
  },
  {
    id: "general",
    title: "Region",
    description: "Your timezone and the dialing code added to phone numbers typed without one.",
    icon: "Cloud",
    fields: [
      { key: "PUBLIC_URL", label: "Public backend URL", type: "url", placeholder: "https://api.yourcrm.com",
        help: "Public https address of THIS backend. Used in webhook URLs, WhatsApp links and PDFs.", validate: v.url },
      { key: "CORS_ORIGINS", label: "Allowed front-end origins", type: "text", placeholder: "https://crm.yourcompany.com, http://localhost:5173",
        help: "Comma-separated list of websites allowed to use this API (your CRM front-end address). Use * only for quick demos.", validate: v.origins },
      { key: "DEFAULT_COUNTRY_CODE", label: "Default dialing code", type: "text", placeholder: "91",
        help: "Added to phone numbers typed without a country code (digits only, no +).", validate: v.countryCode },
      { key: "TIMEZONE", label: "Timezone", type: "text", placeholder: "Asia/Kolkata",
        help: "IANA timezone for “today”, daily reports, schedules, attendance and reminders. Empty = the platform default.", validate: v.timezone },
    ],
  },
  {
    id: "ai",
    title: "AI (OpenAI-compatible)",
    description: "Powers Review Meeting, Sales Training, AI Mentor, lead scoring and the lead assistant.",
    icon: "Bot",
    test: true,
    docsUrl: "https://platform.openai.com/api-keys",
    fields: [
      { key: "OPENAI_API_KEY", label: "API key", type: "secret", secret: true, required: true, placeholder: "sk-…", help: "Create one at platform.openai.com → API keys.", validate: v.minLen(10) },
      { key: "OPENAI_CHAT_MODEL", label: "Default model", type: "text", placeholder: "gpt-4o-mini", help: "Used unless a model is chosen in Settings → AI." },
      { key: "OPENAI_BASE_URL", label: "Custom endpoint (optional)", type: "url", advanced: true, placeholder: "https://openrouter.ai/api/v1",
        help: "Only for OpenAI-compatible providers (Azure, OpenRouter, local models…). Leave blank for OpenAI.", validate: v.url },
    ],
  },
  {
    id: "whatsapp",
    title: "WhatsApp Cloud API",
    description: "Send & receive WhatsApp messages, manage templates, billing and bulk campaigns.",
    icon: "WhatsApp",
    test: true,
    webhook: true,
    docsUrl: "https://developers.facebook.com/docs/whatsapp/cloud-api/get-started",
    fields: [
      { key: "WHATSAPP_TOKEN", label: "Access token", type: "secret", secret: true, required: true, placeholder: "EAAG…",
        help: "Permanent System-User token with whatsapp_business_management + whatsapp_business_messaging (Meta Business Settings → System users).", validate: v.minLen(20) },
      { key: "WA_PHONE_NUMBER_ID", label: "Phone number ID", type: "text", required: true, placeholder: "109876543210987",
        help: "Meta → WhatsApp → API Setup → Phone number ID (not the phone number itself).", validate: v.digits },
      { key: "WABA_ID", label: "WhatsApp Business Account ID", type: "text", required: true, placeholder: "123456789012345",
        help: "Needed for templates, billing and analytics.", validate: v.digits },
      { key: "WA_VERIFY_TOKEN", label: "Webhook verify token", type: "text", generate: "token",
        help: "Your workspace's own verification code (created for you). Paste it in Meta → WhatsApp → Configuration → Webhook “Verify token”, together with the Callback URL shown above.", validate: v.minLen(6) },
      { key: "META_APP_SECRET", label: "App secret", type: "secret", secret: true,
        help: "Meta App → Settings → Basic → App secret. Needed so the CRM can trust the messages Meta sends to the webhook.", validate: v.minLen(10) },
      { key: "META_APP_ID", label: "Meta App ID", type: "text", advanced: true, placeholder: "1234567890", help: "Needed for uploading template media (images, videos, documents).", validate: v.digits },
      // how WhatsApp was connected: "embedded" (one-click, via the platform's Meta app) or "" (own Meta app). Set by the server.
      { key: "WA_CONNECT_MODE", label: "Connection mode", type: "text", hidden: true },
      { key: "WA_EVENTS_SECRET", label: "Events endpoint secret", type: "secret", secret: true, advanced: true, generate: "hex",
        help: "Shared secret for POST /internal/whatsapp/events (template status pushes). The endpoint is disabled until this is set.", validate: v.minLen(8) },
    ],
  },
  {
    id: "metaLeadAds",
    title: "Meta Lead Ads",
    description: "Facebook / Instagram instant-form leads flow into the CRM automatically.",
    icon: "Meta",
    test: true,
    webhook: true,
    docsUrl: "https://developers.facebook.com/docs/marketing-api/guides/lead-ads",
    fields: [
      { key: "META_PAGE_ID", label: "Facebook Page ID", type: "text", required: true, placeholder: "100012345678901", validate: v.digits,
        help: "Also used by Click-to-WhatsApp ads. Page → About → Page transparency → Page ID." },
      // who connected Meta with "Continue with Facebook", and what they picked (JSON, no secrets). Set by the server.
      { key: "META_CONNECT_INFO", label: "Connected with Facebook", type: "text", hidden: true },
      { key: "META_PAGE_ACCESS_TOKEN", label: "Page access token", type: "secret", secret: true, required: true, placeholder: "EAAG…",
        help: "A PAGE token with leads_retrieval + pages_manage_metadata. Subscribe the Page to the “leadgen” webhook field.", validate: v.minLen(20) },
    ],
  },
  {
    id: "metaAds",
    title: "Meta Ads Manager (Click-to-WhatsApp)",
    description: "Create, track and attribute Click-to-WhatsApp ad campaigns from inside the CRM.",
    icon: "Meta",
    test: true,
    docsUrl: "https://developers.facebook.com/docs/marketing-api/get-started",
    fields: [
      { key: "META_ADS_ACCESS_TOKEN", label: "Ads access token", type: "secret", secret: true, required: true, placeholder: "EAAG…",
        help: "Needs ads_management + ads_read + business_management.", validate: v.minLen(20) },
      { key: "META_AD_ACCOUNT_ID", label: "Ad account ID", type: "text", required: true, placeholder: "act_1234567890", validate: v.adAccount,
        help: "Ads Manager → Account overview. The act_ prefix is optional." },
      { key: "CTWA_WHATSAPP_NUMBER", label: "WhatsApp number for ads", type: "text", placeholder: "919876543210",
        help: "The number (digits only) that Click-to-WhatsApp ads open." },
      { key: "META_INSTAGRAM_ACTOR_ID", label: "Instagram account ID", type: "text", advanced: true, validate: v.digits, help: "Optional — to run ads as your Instagram account." },
    ],
  },
  {
    id: "metaCapi",
    title: "Meta Conversions API",
    description: "Send CRM stage changes (Qualified, Won…) back to Meta so ads optimise for lead quality.",
    icon: "BarChart3",
    test: true,
    docsUrl: "https://developers.facebook.com/docs/marketing-api/conversions-api",
    fields: [
      { key: "META_CAPI_DATASET_ID", label: "Dataset (Pixel) ID", type: "text", required: true, validate: v.digits, help: "Events Manager → Data sources → your dataset → Settings." },
      { key: "META_CAPI_ACCESS_TOKEN", label: "Conversions API token", type: "secret", secret: true, required: true, help: "Events Manager → Settings → Conversions API → Generate access token.", validate: v.minLen(20) },
      { key: "META_CAPI_TEST_EVENT_CODE", label: "Test event code", type: "text", help: "Optional — while set, events appear in Events Manager → Test events instead of counting. Clear it to go live." },
      { key: "META_CTWA_DATASET_ID", label: "Click-to-WhatsApp dataset ID", type: "text", advanced: true, validate: v.digits, help: "Only if you use a separate dataset for CTWA ads." },
      { key: "META_CTWA_ACCESS_TOKEN", label: "Click-to-WhatsApp token", type: "secret", secret: true, advanced: true, help: "Defaults to the token above." },
      { key: "META_CAPI_API_VERSION", label: "API version", type: "text", advanced: true, placeholder: "v21.0", validate: v.apiVersion },
      { key: "META_CAPI_LEAD_EVENT_SOURCE", label: "Lead event source", type: "text", advanced: true, placeholder: "CRM" },
      { key: "META_CAPI_EVENT_SOURCE", label: "Event source name", type: "text", advanced: true, placeholder: "generic-crm" },
    ],
  },
  {
    id: "leadApi",
    title: "Website & Zapier lead intake",
    description: "A public API so website forms, Zapier or Google Ads can push leads straight into the CRM.",
    icon: "Link",
    lead: true,
    fields: [
      { key: "LEAD_API_KEY", label: "API key", type: "secret", secret: true, required: true, generate: "token",
        help: "Send it as the x-api-key header to POST {Public URL}/api/public/leads.", validate: v.minLen(16) },
    ],
  },
  {
    id: "storage",
    title: "File storage (AWS S3)",
    description: "Stores HR Portal documents. Employee records work without it; uploads need it.",
    icon: "HardDrive",
    test: true,
    enabledKey: "USE_S3",
    docsUrl: "https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html",
    fields: [
      { key: "USE_S3", label: "Enable S3 uploads", type: "boolean" },
      { key: "S3_BUCKET", label: "Bucket name", type: "text", required: true, placeholder: "my-crm-documents", validate: v.bucket },
      { key: "S3_REGION", label: "Region", type: "text", required: true, placeholder: "ap-south-1", validate: v.region },
      { key: "AWS_ACCESS_KEY_ID", label: "Access key ID", type: "secret", secret: true, required: true, placeholder: "AKIA…", validate: v.minLen(16) },
      { key: "AWS_SECRET_ACCESS_KEY", label: "Secret access key", type: "secret", secret: true, required: true, validate: v.minLen(20),
        help: "Use an IAM user limited to this bucket (s3:PutObject, GetObject, DeleteObject)." },
    ],
  },
  {
    id: "attendance",
    title: "Office location & attendance",
    description: "Pin your office on Google Maps. Employees can only clock in/out when they are physically inside the radius.",
    icon: "MapPin",
    maps: true,
    fields: [
      { key: "OFFICE_LAT", label: "Office latitude", type: "text", required: true, placeholder: "12.9716", validate: v.lat },
      { key: "OFFICE_LNG", label: "Office longitude", type: "text", required: true, placeholder: "77.5946", validate: v.lng },
      { key: "OFFICE_RADIUS_M", label: "Allowed radius (metres)", type: "number", placeholder: "50", help: "How close an employee must be to the office. Default 20.", validate: v.posNumber(5000) },
      { key: "OFFICE_GEO_ACCURACY_CAP", label: "GPS accuracy allowance (metres)", type: "number", advanced: true, placeholder: "50", help: "Extra metres granted for a phone's own GPS error. 0 = strict.", validate: v.posNumber(1000) },
      { key: "ATTENDANCE_WEEKLY_OFF", label: "Weekly off days", type: "weekdays", advanced: true, help: "Days that are not working days." , validate: v.weekdays },
      { key: "ATTENDANCE_PUBLIC_URL", label: "Attendance link base URL", type: "url", advanced: true, placeholder: "https://api.yourcrm.com", help: "Defaults to the Public backend URL.", validate: v.url },
      { key: "ATTENDANCE_SECRET", label: "Attendance shared secret", type: "secret", secret: true, advanced: true, generate: "hex", help: "If set, the WhatsApp→attendance hook must send it as x-attendance-secret.", validate: v.minLen(8) },
      { key: "ATTENDANCE_REPORT_TEMPLATE", label: "Monthly report WhatsApp template", type: "text", advanced: true, placeholder: "attendance_report", help: "Approved template with a DOCUMENT header and 2 body variables.", validate: v.waTemplate },
      { key: "ATTENDANCE_REPORT_TEMPLATE_LANG", label: "Template language", type: "text", advanced: true, placeholder: "en", validate: v.lang },
    ],
  },
];

const byId = new Map(GROUPS.map((g) => [g.id, g]));
const fieldIndex = new Map();
for (const g of GROUPS) for (const f of g.fields) fieldIndex.set(f.key, { group: g, field: f });

module.exports = { GROUPS, getGroup: (id) => byId.get(id), getField: (key) => fieldIndex.get(key)?.field, groupOfField: (key) => fieldIndex.get(key)?.group, ALL_KEYS: [...fieldIndex.keys()] };
