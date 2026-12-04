// "Test connection" implementations for Settings → Connectors, plus the Google Maps link resolver.
// Every tester receives `get(KEY)` which returns the value being tested (what the admin just typed, falling back to the
// saved value) and resolves to { ok, message, warnings? }. Secrets are never echoed back in a message.
const axios = require("axios");
const env = require("../config/env");

const TIMEOUT = 12000;
const http = axios.create({ timeout: TIMEOUT, validateStatus: () => true });

const graphBase = () => `https://graph.facebook.com/${env.whatsapp.graphVersion || "v24.0"}`;

async function graph(path, token, params = {}) {
  let r;
  try { r = await http.get(`${graphBase()}/${path}`, { params, headers: { Authorization: `Bearer ${String(token).trim()}` } }); }
  catch (e) { return { ok: false, error: e.code === "ECONNABORTED" ? "Timed out reaching Meta" : `Could not reach Meta (${e.code || e.message})` }; }
  if (r.status >= 200 && r.status < 300) return { ok: true, data: r.data };
  const m = r.data?.error;
  return { ok: false, status: r.status, error: m?.error_user_msg || m?.message || `Meta returned HTTP ${r.status}`, code: m?.code };
}
const metaHint = (r) => (r.code === 190 ? `${r.error} — the token is invalid or expired.` : r.status === 400 && /does not exist|unsupported get request/i.test(r.error) ? `${r.error} — check the ID, and that this token has access to it.` : r.error);

const testers = {
  async ai(get) {
    const key = get("OPENAI_API_KEY");
    if (!key) return { ok: false, message: "Enter the API key first." };
    const base = (get("OPENAI_BASE_URL") || "https://api.openai.com/v1").replace(/\/+$/, "");
    let r;
    try { r = await http.get(`${base}/models`, { headers: { Authorization: `Bearer ${key}` } }); }
    catch (e) { return { ok: false, message: `Could not reach ${new URL(base).host} (${e.code || e.message})` }; }
    if (r.status === 401) return { ok: false, message: "The API key was rejected (401). Check that it is correct and still active." };
    if (r.status < 200 || r.status >= 300) return { ok: false, message: r.data?.error?.message || `The AI endpoint answered HTTP ${r.status}` };
    const ids = (r.data?.data || []).map((m) => m.id);
    const model = get("OPENAI_CHAT_MODEL") || "gpt-4o-mini";
    const warnings = ids.length && !ids.includes(model) && /api\.openai\.com/.test(base) ? [`Model “${model}” was not found for this key — pick one that exists or AI calls will fail.`] : [];
    return { ok: true, message: `Key is valid${ids.length ? ` (${ids.length} models available)` : ""}.`, warnings };
  },

  async whatsapp(get) {
    const token = get("WHATSAPP_TOKEN"), phoneId = get("WA_PHONE_NUMBER_ID"), waba = get("WABA_ID");
    if (!token) return { ok: false, message: "Enter the access token first." };
    if (!phoneId && !waba) return { ok: false, message: "Enter the Phone number ID and/or WABA ID to test." };
    const parts = [], warnings = [];
    if (phoneId) {
      const r = await graph(phoneId, token, { fields: "display_phone_number,verified_name,quality_rating" });
      if (!r.ok) return { ok: false, message: `Phone number: ${metaHint(r)}` };
      parts.push(`${r.data.display_phone_number || phoneId}${r.data.verified_name ? ` (${r.data.verified_name})` : ""}${r.data.quality_rating ? `, quality ${r.data.quality_rating}` : ""}`);
    } else warnings.push("Phone number ID is missing — messages cannot be sent without it.");
    if (waba) {
      const r = await graph(waba, token, { fields: "name" });
      if (!r.ok) return { ok: false, message: `Business account: ${metaHint(r)}` };
      parts.push(`account “${r.data.name || waba}”`);
    } else warnings.push("WABA ID is missing — templates, billing and analytics will not work.");
    if (!get("WA_VERIFY_TOKEN")) warnings.push("No webhook verify token yet — set one so Meta can verify the webhook.");
    if (!get("META_APP_SECRET")) warnings.push("No app secret — incoming webhooks will not be signature-checked.");
    return { ok: true, message: `Connected: ${parts.join(" · ")}`, warnings };
  },

  async metaLeadAds(get) {
    const token = get("META_PAGE_ACCESS_TOKEN"), page = get("META_PAGE_ID");
    if (!token || !page) return { ok: false, message: "Enter both the Page ID and the Page access token." };
    const r = await graph(page, token, { fields: "name" });
    if (!r.ok) return { ok: false, message: metaHint(r) };
    return { ok: true, message: `Connected to Page “${r.data.name || page}”. Remember to subscribe the Page to the “leadgen” webhook field.` };
  },

  async metaAds(get) {
    const token = get("META_ADS_ACCESS_TOKEN") || get("WHATSAPP_TOKEN"), acct = get("META_AD_ACCOUNT_ID");
    if (!token || !acct) return { ok: false, message: "Enter the access token and the ad account ID." };
    const r = await graph(`act_${acct.replace(/^act_/, "")}`, token, { fields: "name,currency,account_status" });
    if (!r.ok) return { ok: false, message: metaHint(r) };
    const status = { 1: "active", 2: "disabled", 3: "unsettled", 7: "pending review", 9: "in grace period", 101: "closed" }[r.data.account_status] || "unknown status";
    return { ok: true, message: `Connected to ad account “${r.data.name || acct}” (${r.data.currency || "?"}, ${status}).`, warnings: r.data.account_status && r.data.account_status !== 1 ? [`The ad account is ${status}.`] : [] };
  },

  async metaCapi(get) {
    const token = get("META_CAPI_ACCESS_TOKEN") || get("META_CTWA_ACCESS_TOKEN"), ds = get("META_CAPI_DATASET_ID") || get("META_CTWA_DATASET_ID");
    if (!token || !ds) return { ok: false, message: "Enter the dataset ID and the Conversions API token." };
    const r = await graph(ds, token, { fields: "name" });
    if (!r.ok) return { ok: false, message: metaHint(r) };
    const warnings = get("META_CAPI_TEST_EVENT_CODE") ? ["A test event code is set — events go to Events Manager → Test events and do NOT count until you clear it."] : [];
    return { ok: true, message: `Connected to dataset “${r.data.name || ds}”.`, warnings };
  },

  async storage(get) {
    const bucket = get("S3_BUCKET"), region = get("S3_REGION"), accessKeyId = get("AWS_ACCESS_KEY_ID"), secretAccessKey = get("AWS_SECRET_ACCESS_KEY");
    if (!bucket || !region || !accessKeyId || !secretAccessKey) return { ok: false, message: "Enter bucket, region, access key ID and secret access key." };
    const { S3Client, HeadBucketCommand } = require("@aws-sdk/client-s3");
    const client = new S3Client({ region, credentials: { accessKeyId, secretAccessKey }, maxAttempts: 1 });
    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: AbortSignal.timeout(TIMEOUT) });
      return { ok: true, message: `Bucket “${bucket}” is reachable in ${region}.` };
    } catch (e) {
      const code = e.$metadata?.httpStatusCode;
      if (code === 403) return { ok: false, message: "Access denied — the keys are valid but not allowed to use this bucket (needs s3:ListBucket, PutObject, GetObject, DeleteObject)." };
      if (code === 404) return { ok: false, message: `Bucket “${bucket}” does not exist.` };
      if (code === 301) return { ok: false, message: "The bucket is in a different region — fix the Region field." };
      if (/InvalidAccessKeyId|SignatureDoesNotMatch|credentials/i.test(`${e.name} ${e.message}`)) return { ok: false, message: "AWS rejected the access keys." };
      return { ok: false, message: `S3 check failed: ${e.name === "TimeoutError" ? "timed out" : e.message}` };
    } finally { client.destroy(); }
  },

  // Throw-away connection: the live one is never touched.
  async database(get) {
    const uri = get("MONGO_URI");
    if (!uri) return { ok: false, message: "Paste the connection string first." };
    const mongoose = require("mongoose");
    const open = () => mongoose.createConnection(uri, { serverSelectionTimeoutMS: 10000 }).asPromise();
    let conn;
    try {
      try { conn = await open(); }
      catch (e) {
        // Some Windows/ISP/VPN resolvers refuse SRV lookups — same workaround server.js applies at boot.
        if (!(/^mongodb\+srv:/i.test(uri) && /querySrv|ECONNREFUSED/i.test(String(e.message)))) throw e;
        const servers = (process.env.DNS_SERVERS || "8.8.8.8,1.1.1.1").split(",").map((s) => s.trim()).filter(Boolean);
        require("dns").setServers(servers);
        conn = await open();
      }
      await conn.db.admin().ping();
      const name = conn.name || conn.db.databaseName;
      const warnings = [];
      if (name === "test") warnings.push("No database name in the connection string — MongoDB is using a database called “test”. Add your database name right after the host, before the “?” (…mongodb.net/my_crm?…).");
      if (/appName=[^&]*\//i.test(uri)) warnings.push("The text after “appName=” contains a “/”, so the database name was swallowed into the options. Move /<database> to just after the host.");
      return { ok: true, message: `Connected to database “${name}”.`, warnings };
    } catch (e) {
      const m = String(e.message || e);
      if (/bad auth|authentication failed/i.test(m)) return { ok: false, message: "Authentication failed — wrong username or password (special characters in the password must be URL-encoded)." };
      if (/ENOTFOUND|querySrv|ECONNREFUSED/i.test(m)) return { ok: false, message: "Could not find the database server — check the host name and your network." };
      if (/timed out|Server selection/i.test(m)) return { ok: false, message: "Timed out. In MongoDB Atlas → Network Access, allow this server's IP address." };
      return { ok: false, message: m.slice(0, 300) };
    } finally { if (conn) conn.close().catch(() => {}); }
  },
};

// ── Google Maps link → coordinates ─────────────────────────────────────────
const MAPS_HOST = /^(?:[a-z0-9-]+\.)*(?:google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})|goo\.gl|g\.co)$/i;
const inRange = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

function coordsFromText(text) {
  const t = (() => { try { return decodeURIComponent(text); } catch { return text; } })();
  const patterns = [
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,                                   // the actual pinned place
    /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,                                        // map centre
    /[?&](?:q|ll|query|center|destination)=(?:loc:)?(-?\d+(?:\.\d+)?)[,+ ]\s*(-?\d+(?:\.\d+)?)/,
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (m && inRange(+m[1], +m[2])) return { lat: +m[1], lng: +m[2] };
  }
  return null;
}

async function resolveMapsLocation(input) {
  const s = String(input || "").trim();
  if (!s) throw Object.assign(new Error("Paste a Google Maps link or “latitude, longitude”."), { status: 400 });
  const plain = /^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)$/.exec(s);
  if (plain) {
    if (!inRange(+plain[1], +plain[2])) throw Object.assign(new Error("Those coordinates are out of range."), { status: 400 });
    return { lat: +plain[1], lng: +plain[2], from: "coordinates" };
  }
  let url;
  try { url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { throw Object.assign(new Error("That is not a link or a coordinate pair."), { status: 400 }); }
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== "https:" || !MAPS_HOST.test(url.hostname)) throw Object.assign(new Error("Only Google Maps links are accepted."), { status: 400 });
    const direct = coordsFromText(url.href);
    if (direct) return { ...direct, from: "link" };
    let r;
    try { r = await axios.get(url.href, { maxRedirects: 0, timeout: 8000, validateStatus: (c) => c < 400, headers: { "User-Agent": "Mozilla/5.0 (compatible; CRM-MapsResolver)", "Accept-Language": "en" } }); }
    catch { throw Object.assign(new Error("Could not open that link. Open the place in Google Maps, right-click the pin and copy the coordinates instead."), { status: 422 }); }
    if (r.status >= 300 && r.headers.location) { url = new URL(r.headers.location, url); continue; }
    const body = typeof r.data === "string" ? r.data.slice(0, 400000) : "";
    const inBody = coordsFromText(body.match(/https:\/\/www\.google\.[a-z.]+\/maps[^"'\s<]*/)?.[0] || "") || coordsFromText(body.match(/!3d-?\d+(?:\.\d+)?!4d-?\d+(?:\.\d+)?/)?.[0] || "");
    if (inBody) return { ...inBody, from: "link" };
    break;
  }
  throw Object.assign(new Error("No coordinates found in that link. In Google Maps right-click the exact spot and click the coordinates to copy them, then paste here."), { status: 422 });
}

async function runTest(groupId, get) {
  const t = testers[groupId];
  if (!t) return { ok: false, message: "This connector has no automatic test." };
  try { return await t(get); }
  catch (e) { return { ok: false, message: `Test failed: ${String(e.message || e).slice(0, 300)}` }; }
}

module.exports = { runTest, resolveMapsLocation, testers, _test: { coordsFromText } };
