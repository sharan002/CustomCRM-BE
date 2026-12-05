// Data store for AI Studio pages (plan feature "studio"). A Studio page runs in a sandboxed iframe and reaches this API
// only through the CRM's bridge (frontend components/ExtensionFrame.tsx), with the signed-in user's own session —
// so it can never read another workspace, and never more than that user could.
//
//   GET    /extensions/data/:collection?page=&limit=&where={"field":"value"}
//   POST   /extensions/data/:collection             { data }
//   GET    /extensions/data/:collection/:id
//   PUT    /extensions/data/:collection/:id         { data }  (replaces data)
//   DELETE /extensions/data/:collection/:id      admins, or the person who created the document
const router = require("express").Router();
const mongoose = require("mongoose");
const { auth } = require("../middleware/auth");
const { ExtensionDoc } = require("../models");

const MAX_DOC_BYTES = 32 * 1024;
const MAX_DOCS_PER_COLLECTION = 50000;
const COLLECTION_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

const bad = (status, message) => Object.assign(new Error(message), { status });
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!e.status) console.error("extensions route:", e);
  res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Something went wrong." });
});
const coll = (req) => {
  const c = String(req.params.collection || "");
  if (!COLLECTION_RE.test(c)) throw bad(400, "Collection names use lower-case letters, digits, - and _ (max 40).");
  return c;
};
const validId = (id) => mongoose.isValidObjectId(id) && /^[a-f0-9]{24}$/i.test(String(id));

// Only plain JSON (no keys starting with $ or containing dots, which MongoDB would interpret).
function cleanData(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) throw bad(400, "Send { data: { … } } with an object.");
  const json = JSON.stringify(d);
  if (Buffer.byteLength(json) > MAX_DOC_BYTES) throw bad(413, "This document is larger than 32 KB.");
  const walk = (v, depth) => {
    if (depth > 8) throw bad(400, "The document is nested too deeply.");
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      if (k.startsWith("$") || k.includes(".")) throw bad(400, `Field names cannot start with $ or contain dots ("${k.slice(0, 40)}").`);
      walk(x, depth + 1);
    }
  };
  const copy = JSON.parse(json);
  walk(copy, 0);
  return copy;
}

const toPublic = (r) => ({ _id: String(r._id), data: r.data || {}, createdBy: r.createdBy, updatedBy: r.updatedBy, createdAt: r.createdAt, updatedAt: r.updatedAt });

router.get("/extensions/data/:collection", auth, wrap(async (req, res) => {
  const c = coll(req);
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const q = { collectionName: c };
  if (req.query.where) {
    let where;
    try { where = JSON.parse(String(req.query.where)); } catch { throw bad(400, "where must be a JSON object."); }
    if (!where || typeof where !== "object" || Array.isArray(where)) throw bad(400, "where must be a JSON object.");
    for (const [k, v] of Object.entries(where).slice(0, 10)) {
      if (!FIELD_RE.test(k)) throw bad(400, `Cannot filter on "${String(k).slice(0, 40)}".`);
      if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw bad(400, "Filter values must be text, numbers, true/false or null.");
      q[`data.${k}`] = v;
    }
  }
  const [rows, total] = await Promise.all([
    ExtensionDoc.find(q).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    ExtensionDoc.countDocuments(q),
  ]);
  res.json({ success: true, items: rows.map(toPublic), total, page, pages: Math.max(1, Math.ceil(total / limit)) });
}));

router.get("/extensions/data/:collection/:id", auth, wrap(async (req, res) => {
  const c = coll(req);
  if (!validId(req.params.id)) throw bad(404, "Not found.");
  const r = await ExtensionDoc.findOne({ _id: req.params.id, collectionName: c }).lean();
  if (!r) throw bad(404, "Not found.");
  res.json({ success: true, item: toPublic(r) });
}));

router.post("/extensions/data/:collection", auth, wrap(async (req, res) => {
  const c = coll(req);
  const data = cleanData(req.body?.data);
  if ((await ExtensionDoc.countDocuments({ collectionName: c })) >= MAX_DOCS_PER_COLLECTION) throw bad(402, "This collection is full.");
  const r = await ExtensionDoc.create({ collectionName: c, data, createdBy: req.user.username, updatedBy: req.user.username });
  res.status(201).json({ success: true, item: toPublic(r.toObject()) });
}));

router.put("/extensions/data/:collection/:id", auth, wrap(async (req, res) => {
  const c = coll(req);
  if (!validId(req.params.id)) throw bad(404, "Not found.");
  const data = cleanData(req.body?.data);
  const r = await ExtensionDoc.findOneAndUpdate({ _id: req.params.id, collectionName: c }, { $set: { data, updatedBy: req.user.username } }, { new: true }).lean();
  if (!r) throw bad(404, "Not found.");
  res.json({ success: true, item: toPublic(r) });
}));

router.delete("/extensions/data/:collection/:id", auth, wrap(async (req, res) => {
  const c = coll(req);
  if (!validId(req.params.id)) throw bad(404, "Not found.");
  const doc = await ExtensionDoc.findOne({ _id: req.params.id, collectionName: c }).select("createdBy").lean();
  if (!doc) throw bad(404, "Not found.");
  if (req.user.role !== "admin" && doc.createdBy !== req.user.username) throw bad(403, "Only an admin or the person who added this can delete it.");
  await ExtensionDoc.deleteOne({ _id: doc._id });
  res.json({ success: true });
}));

module.exports = router;
