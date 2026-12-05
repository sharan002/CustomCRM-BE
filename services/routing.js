// Routing for the shared endpoints on the platform domain:
//
//   GET  https://<platform>/webhooks/meta     Meta's verification: the verify token says which workspace it is
//   POST https://<platform>/webhooks/meta     events: WhatsApp phone number id / WABA id / Facebook Page id → workspace
//   POST https://<platform>/api/public/leads  website forms: the x-api-key says which workspace it is
//
// Each workspace has its own verification code, phone number(s), page and API key; this index (Tenant.routing in the
// platform database) maps them back. Secrets are stored only as SHA-256 hashes. A phone number / WhatsApp account /
// page can belong to ONE workspace only, so nobody can claim another company's number to read its messages.
const mongoose = require("mongoose");
const tenancy = require("./tenancy");
const { sha256 } = require("./secretBox");

const P = () => require("../models/platform");
const ids = (...v) => [...new Set(v.map((x) => String(x || "").trim()).filter(Boolean))];

function routingOf(values = {}) {
  return {
    verifyTokenHash: values.WA_VERIFY_TOKEN ? sha256(values.WA_VERIFY_TOKEN) : "",
    phoneNumberIds: ids(values.WA_PHONE_NUMBER_ID),
    wabaIds: ids(values.WABA_ID),
    pageIds: ids(values.META_PAGE_ID),
    leadKeyHash: values.LEAD_API_KEY ? sha256(values.LEAD_API_KEY) : "",
    embedded: values.WA_CONNECT_MODE === "embedded",
    hasAppSecret: !!values.META_APP_SECRET,
  };
}

const cache = new Map(); // "kind:value" -> { id, at }
async function sync(tenant, values) {
  await P().Tenant().updateOne({ _id: tenant.id }, { $set: { routing: routingOf(values) } });
  cache.clear();
}

const FIELD = { verify: "routing.verifyTokenHash", phone: "routing.phoneNumberIds", waba: "routing.wabaIds", page: "routing.pageIds", leadKey: "routing.leadKeyHash" };
const HASHED = new Set(["verify", "leadKey"]);

// Returns the (shaped) workspace that owns this value, or null. Suspended / deleted workspaces are not returned.
async function find(kind, value) {
  if (!value || !FIELD[kind]) return null;
  const key = `${kind}:${value}`;
  const hit = cache.get(key);
  let id = hit && Date.now() - hit.at < 30000 ? hit.id : undefined;
  if (id === undefined) {
    const doc = await P().Tenant().findOne({ [FIELD[kind]]: HASHED.has(kind) ? sha256(value) : String(value), status: "active" }).select("_id").lean();
    id = doc ? String(doc._id) : null;
    if (cache.size > 5000) cache.clear();
    cache.set(key, { id, at: Date.now() });
  }
  return id ? tenancy.getTenant({ id }) : null;
}

// Is any of these already used by ANOTHER workspace? → human-readable reason, or null.
async function conflict(tenantId, { phoneNumberId, wabaId, pageId, verifyToken, leadKey } = {}) {
  const others = { _id: { $ne: new mongoose.Types.ObjectId(tenantId) }, status: { $ne: "deleted" } };
  const T = P().Tenant();
  if (phoneNumberId && (await T.exists({ ...others, "routing.phoneNumberIds": String(phoneNumberId) }))) return "This WhatsApp number is already connected to another workspace.";
  if (wabaId && (await T.exists({ ...others, "routing.wabaIds": String(wabaId) }))) return "This WhatsApp Business Account is already connected to another workspace.";
  if (pageId && (await T.exists({ ...others, "routing.pageIds": String(pageId) }))) return "This Facebook Page is already connected to another workspace.";
  if (verifyToken && (await T.exists({ ...others, "routing.verifyTokenHash": sha256(verifyToken) }))) return "That verify token is already used — click Generate for a new one.";
  if (leadKey && (await T.exists({ ...others, "routing.leadKeyHash": sha256(leadKey) }))) return "That API key is already used — click Generate for a new one.";
  return null;
}

module.exports = { sync, find, conflict, routingOf };
