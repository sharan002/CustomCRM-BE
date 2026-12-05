// Records of custom modules (settings.modules) — Patients, Properties, Site visits… Mounted after the workspace
// middleware: every query runs against the signed-in user's own workspace database.
//
//   GET    /modules/:key/records?q=&page=&limit=&sort=   list (sort: -createdAt | createdAt | title | -title | -updatedAt)
//   POST   /modules/:key/records                         { data }
//   GET    /modules/:key/records/:id
//   PUT    /modules/:key/records/:id                     { data }  (only the fields sent change)
//   DELETE /modules/:key/records/:id                     admins, or the person who created the record
//
// Access: the module must exist and the user's role must be in module.roles.
const router = require("express").Router();
const mongoose = require("mongoose");
const { auth } = require("../middleware/auth");
const { ModuleRecord } = require("../models");
const S = require("../services/settings");

const MAX_RECORDS_PER_MODULE = 100000;
const MAX_TEXT = 5000;
const MAX_DOC_BYTES = 64 * 1024;

const bad = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function moduleFor(req) {
  const s = await S.getSettings();
  const mod = (s.modules || []).find((m) => m.key === req.params.key);
  if (!mod) throw bad(404, "This module does not exist.");
  if (!mod.roles.includes(req.user.role)) throw bad(403, "You do not have access to this module.");
  return mod;
}

// Coerces each value to its field type; unknown keys are dropped. Returns { values, errors }.
function cleanValues(fields, input) {
  const values = {};
  const errors = [];
  for (const f of fields) {
    if (!Object.prototype.hasOwnProperty.call(input, f.key)) continue;
    let v = input[f.key];
    if (v === "" || v === null || v === undefined || (Array.isArray(v) && !v.length)) { values[f.key] = null; continue; }
    switch (f.type) {
      case "number": case "currency":
        v = Number(v);
        if (!Number.isFinite(v)) { errors.push(`${f.label} must be a number.`); continue; }
        break;
      case "checkbox": v = v === true || v === "true" || v === "yes" || v === 1 || v === "1"; break;
      case "date": {
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) { errors.push(`${f.label} must be a date.`); continue; }
        v = d.toISOString().slice(0, 10);
        break;
      }
      case "select":
        v = String(v);
        if (!f.options.includes(v)) { errors.push(`${f.label}: "${v.slice(0, 40)}" is not one of the choices.`); continue; }
        break;
      case "multiselect":
        v = (Array.isArray(v) ? v : String(v).split(",")).map((x) => String(x).trim()).filter(Boolean);
        if (v.some((x) => !f.options.includes(x))) { errors.push(`${f.label}: only the listed choices are allowed.`); continue; }
        break;
      case "email":
        v = String(v).trim().slice(0, 200);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { errors.push(`${f.label} is not a valid email address.`); continue; }
        break;
      case "url":
        v = String(v).trim().slice(0, 2000);
        if (!/^https?:\/\/\S+$/i.test(v)) { errors.push(`${f.label} must start with http:// or https://`); continue; }
        break;
      default: v = String(v).trim().slice(0, MAX_TEXT);
    }
    values[f.key] = v;
  }
  return { values, errors };
}

const textOf = (v) => (v === null || v === undefined ? "" : Array.isArray(v) ? v.join(" ") : String(v));
function derived(mod, data) {
  const title = textOf(data[mod.titleField]).slice(0, 200);
  const searchText = mod.fields.map((f) => textOf(data[f.key])).filter(Boolean).join(" ").toLowerCase().slice(0, 4000);
  return { title, searchText };
}

function assertComplete(mod, data) {
  const missing = mod.fields.filter((f) => f.required && (data[f.key] === null || data[f.key] === undefined || data[f.key] === "" || (Array.isArray(data[f.key]) && !data[f.key].length)));
  if (missing.length) throw bad(400, `Please fill in: ${missing.map((f) => f.label).join(", ")}`);
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_DOC_BYTES) throw bad(413, "This record is too large.");
}

const toPublic = (r) => ({ _id: String(r._id), data: r.data || {}, title: r.title, createdBy: r.createdBy, updatedBy: r.updatedBy, createdAt: r.createdAt, updatedAt: r.updatedAt });
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!e.status) console.error("modules route:", e);
  res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Something went wrong. Please try again." });
});
const validId = (id) => mongoose.isValidObjectId(id) && /^[a-f0-9]{24}$/i.test(String(id));

const SORTS = { "-createdAt": { createdAt: -1 }, createdAt: { createdAt: 1 }, title: { title: 1, createdAt: -1 }, "-title": { title: -1, createdAt: -1 }, "-updatedAt": { updatedAt: -1 } };

router.get("/modules/:key/records", auth, wrap(async (req, res) => {
  const mod = await moduleFor(req);
  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const q = { module: mod.key };
  const term = String(req.query.q || "").trim().toLowerCase().slice(0, 100);
  if (term) q.searchText = { $regex: escapeRe(term) };
  const [rows, total] = await Promise.all([
    ModuleRecord.find(q).sort(SORTS[req.query.sort] || SORTS["-createdAt"]).skip((page - 1) * limit).limit(limit).lean(),
    ModuleRecord.countDocuments(q),
  ]);
  res.json({ success: true, records: rows.map(toPublic), total, page, pages: Math.max(1, Math.ceil(total / limit)), limit });
}));

router.get("/modules/:key/records/:id", auth, wrap(async (req, res) => {
  const mod = await moduleFor(req);
  if (!validId(req.params.id)) throw bad(404, "Record not found.");
  const r = await ModuleRecord.findOne({ _id: req.params.id, module: mod.key }).lean();
  if (!r) throw bad(404, "Record not found.");
  res.json({ success: true, record: toPublic(r) });
}));

router.post("/modules/:key/records", auth, wrap(async (req, res) => {
  const mod = await moduleFor(req);
  const input = req.body?.data;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad(400, "Send the record as { data: { … } }.");
  const { values, errors } = cleanValues(mod.fields, input);
  if (errors.length) throw bad(400, errors.join(" "));
  assertComplete(mod, values);
  if ((await ModuleRecord.countDocuments({ module: mod.key })) >= MAX_RECORDS_PER_MODULE) throw bad(402, `This module already has ${MAX_RECORDS_PER_MODULE.toLocaleString()} records.`);
  const r = await ModuleRecord.create({ module: mod.key, data: values, ...derived(mod, values), createdBy: req.user.username, updatedBy: req.user.username });
  res.status(201).json({ success: true, record: toPublic(r.toObject()) });
}));

router.put("/modules/:key/records/:id", auth, wrap(async (req, res) => {
  const mod = await moduleFor(req);
  if (!validId(req.params.id)) throw bad(404, "Record not found.");
  const input = req.body?.data;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad(400, "Send the changes as { data: { … } }.");
  const r = await ModuleRecord.findOne({ _id: req.params.id, module: mod.key });
  if (!r) throw bad(404, "Record not found.");
  const { values, errors } = cleanValues(mod.fields, input);
  if (errors.length) throw bad(400, errors.join(" "));
  // values of fields removed from the module stay on the record (hidden), like lead custom fields
  const data = { ...(r.data || {}), ...values };
  assertComplete(mod, data);
  r.data = data;
  Object.assign(r, derived(mod, data), { updatedBy: req.user.username });
  r.markModified("data");
  await r.save();
  res.json({ success: true, record: toPublic(r.toObject()) });
}));

router.delete("/modules/:key/records/:id", auth, wrap(async (req, res) => {
  const mod = await moduleFor(req);
  if (!validId(req.params.id)) throw bad(404, "Record not found.");
  const r = await ModuleRecord.findOne({ _id: req.params.id, module: mod.key }).select("createdBy").lean();
  if (!r) throw bad(404, "Record not found.");
  if (req.user.role !== "admin" && r.createdBy !== req.user.username) throw bad(403, "Only an admin or the person who added this record can delete it.");
  await ModuleRecord.deleteOne({ _id: r._id });
  res.json({ success: true });
}));

module.exports = router;
module.exports.cleanValues = cleanValues;
