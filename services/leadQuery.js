// Translates the Leads screen's filter object into a MongoDB query.
//
//   filters = {
//     stages: ["new","won"], stageTypes: ["open"], temperatures: [], sources: [], products: [],
//     assignees: [], cities: [], campaigns: [], tags: [],
//     createdFrom, createdTo, reminderFrom, reminderTo,
//     hasReminder: true|false, reminderOverdue: true, noRemarks: true, unassigned: true,
//     staleDays: 7,                         // no activity in N days
//     logic: "and" | "or",                  // how `conditions` combine (default and)
//     conditions: [ { field, op, value, value2 } ]   // Zoho-style custom filter builder
//   }
//
// `field` is a core field ("name", "city", "createdAt", "deal.value" …) or "cf.<customFieldKey>".
// Everything is validated against allow-lists, user input never reaches Mongo as an operator.
const { dayBounds, dateString, addDays } = require("./time");
const { getSettings } = require("./settings");

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const arr = (v) => (Array.isArray(v) ? v.filter((x) => x !== "" && x !== null && x !== undefined) : v ? [v] : []);

const CORE_FIELDS = {
  name: "text", phone: "text", email: "text", company: "text", designation: "text", city: "text", location: "text",
  source: "text", product: "text", campaign: "text", lostReason: "text", assignedTo: "text", pipeline: "text", temperature: "text",
  tags: "tags", score: "number", "deal.value": "number",
  createdAt: "date", updatedAt: "date", reminder: "date", pipelineChangedAt: "date", lastInteracted: "date", wonAt: "date",
};
const TEXT_OPS = ["is", "isNot", "contains", "notContains", "startsWith", "in", "notIn", "isEmpty", "isNotEmpty"];
const NUM_OPS = ["is", "isNot", "gt", "gte", "lt", "lte", "between", "isEmpty", "isNotEmpty"];
const DATE_OPS = ["is", "before", "after", "between", "today", "last7", "last30", "thisMonth", "isEmpty", "isNotEmpty"];

function dateRangeFor(op, value, value2) {
  const today = dateString();
  switch (op) {
    case "today": { const b = dayBounds(today); return { $gte: b.start, $lte: b.end }; }
    case "last7": return { $gte: dayBounds(addDays(today, -6)).start, $lte: dayBounds(today).end };
    case "last30": return { $gte: dayBounds(addDays(today, -29)).start, $lte: dayBounds(today).end };
    case "thisMonth": return { $gte: dayBounds(today.slice(0, 8) + "01").start, $lte: dayBounds(today).end };
    case "is": { const d = String(value).slice(0, 10); const b = dayBounds(d); return { $gte: b.start, $lte: b.end }; }
    case "before": return { $lt: dayBounds(String(value).slice(0, 10)).start };
    case "after": return { $gt: dayBounds(String(value).slice(0, 10)).end };
    case "between": return { $gte: dayBounds(String(value).slice(0, 10)).start, $lte: dayBounds(String(value2 || value).slice(0, 10)).end };
    default: return null;
  }
}

function conditionToQuery(c, type, path) {
  const { op, value, value2 } = c;
  const empty = { $or: [{ [path]: { $exists: false } }, { [path]: null }, { [path]: "" }, { [path]: [] }] };
  if (op === "isEmpty") return empty;
  if (op === "isNotEmpty") return { $nor: empty.$or };

  if (type === "checkbox") return { [path]: op === "isNot" ? { $ne: true } : value === false || value === "false" ? { $ne: true } : true };

  if (type === "date") {
    const r = dateRangeFor(op, value, value2);
    return r ? { [path]: r } : null;
  }
  if (type === "number") {
    const n = Number(value), n2 = Number(value2);
    if (Number.isNaN(n)) return null;
    switch (op) {
      case "is": return { [path]: n };
      case "isNot": return { [path]: { $ne: n } };
      case "gt": return { [path]: { $gt: n } };
      case "gte": return { [path]: { $gte: n } };
      case "lt": return { [path]: { $lt: n } };
      case "lte": return { [path]: { $lte: n } };
      case "between": return Number.isNaN(n2) ? null : { [path]: { $gte: n, $lte: n2 } };
      default: return null;
    }
  }
  // text / select / multiselect / tags
  const vals = arr(value).map(String);
  if (!vals.length && !["isEmpty", "isNotEmpty"].includes(op)) return null;
  const ci = (v) => new RegExp(`^${esc(v)}$`, "i");
  switch (op) {
    case "is": return { [path]: ci(vals[0]) };
    case "isNot": return { [path]: { $not: ci(vals[0]) } };
    case "contains": return { [path]: new RegExp(esc(vals[0]), "i") };
    case "notContains": return { [path]: { $not: new RegExp(esc(vals[0]), "i") } };
    case "startsWith": return { [path]: new RegExp(`^${esc(vals[0])}`, "i") };
    case "in": return { [path]: { $in: vals.map(ci) } };
    case "notIn": return { [path]: { $nin: vals.map(ci) } };
    default: return null;
  }
}

async function buildLeadQuery({ filters = {}, search = "", view = "all", user, settings } = {}) {
  const s = settings || (await getSettings());
  const and = [];

  // Role scoping — reps only ever see their own leads.
  if (user && user.role !== "admin") and.push({ assignedTo: user.username });

  // Pre-defined views
  const today = dateString();
  const { start: todayStart, end: todayEnd } = dayBounds(today);
  const typeKeys = (t) => s.stages.filter((x) => x.type === t).map((x) => x.key);
  if (view === "won" || view === "purchased") and.push({ pipeline: { $in: typeKeys("won") } });
  else if (view === "lost") and.push({ pipeline: { $in: typeKeys("lost") } });
  else if (view === "junk") and.push({ pipeline: { $in: typeKeys("junk") } });
  else if (view === "reminders") and.push({ reminder: { $ne: null }, pipeline: { $in: typeKeys("open") } });
  else if (view === "today") and.push({ reminder: { $lte: todayEnd, $ne: null }, pipeline: { $in: typeKeys("open") } });
  else if (view === "unassigned") and.push({ $or: [{ assignedTo: "" }, { assignedTo: null }, { assignedTo: { $exists: false } }] });
  else if (view === "active" || view === "leads") and.push({ pipeline: { $in: typeKeys("open") } });
  else if (view?.startsWith?.("stage:")) and.push({ pipeline: view.slice(6) });

  const f = filters || {};
  const inList = (field, list, ci = true) => {
    const v = arr(list).map(String);
    if (v.length) and.push({ [field]: { $in: ci ? v.map((x) => new RegExp(`^${esc(x)}$`, "i")) : v } });
  };
  inList("pipeline", f.stages, false);
  inList("temperature", f.temperatures);
  inList("source", f.sources);
  inList("product", f.products);
  inList("city", f.cities);
  inList("campaign", f.campaigns);
  if (arr(f.assignees).length) and.push({ assignedTo: { $in: arr(f.assignees).map(String) } });
  if (arr(f.tags).length) and.push({ tags: { $in: arr(f.tags).map(String) } });
  if (arr(f.stageTypes).length) and.push({ pipeline: { $in: s.stages.filter((x) => arr(f.stageTypes).includes(x.type)).map((x) => x.key) } });

  if (f.createdFrom || f.createdTo) {
    const r = {};
    if (f.createdFrom) r.$gte = dayBounds(String(f.createdFrom).slice(0, 10)).start;
    if (f.createdTo) r.$lte = dayBounds(String(f.createdTo).slice(0, 10)).end;
    and.push({ createdAt: r });
  }
  if (f.reminderFrom || f.reminderTo) {
    const r = {};
    if (f.reminderFrom) r.$gte = dayBounds(String(f.reminderFrom).slice(0, 10)).start;
    if (f.reminderTo) r.$lte = dayBounds(String(f.reminderTo).slice(0, 10)).end;
    and.push({ reminder: r });
  }
  if (f.hasReminder === true) and.push({ reminder: { $ne: null } });
  if (f.hasReminder === false) and.push({ reminder: null });
  if (f.reminderOverdue) and.push({ reminder: { $lt: new Date(), $ne: null }, pipeline: { $in: typeKeys("open") } });
  if (f.noRemarks) and.push({ $or: [{ remarks: { $exists: false } }, { remarks: { $size: 0 } }] });
  if (f.unassigned) and.push({ $or: [{ assignedTo: "" }, { assignedTo: null }] });
  if (Number(f.staleDays) > 0) and.push({ lastActivityAt: { $lt: new Date(Date.now() - Number(f.staleDays) * 86400000) }, pipeline: { $in: typeKeys("open") } });

  // Custom condition builder
  const cfMap = Object.fromEntries((s.customFields || []).map((c) => [c.key, c]));
  const condQs = [];
  for (const c of Array.isArray(f.conditions) ? f.conditions.slice(0, 25) : []) {
    if (!c || !c.field || !c.op) continue;
    let type, path;
    if (String(c.field).startsWith("cf.")) {
      const def = cfMap[String(c.field).slice(3)];
      if (!def) continue;
      path = `customFields.${def.key}`;
      type = def.type === "currency" ? "number" : def.type;
      if (def.type === "multiselect") type = "text";
    } else if (CORE_FIELDS[c.field]) {
      path = c.field;
      type = CORE_FIELDS[c.field] === "tags" ? "text" : CORE_FIELDS[c.field];
    } else continue;
    const allowed = type === "number" ? NUM_OPS : type === "date" ? DATE_OPS : type === "checkbox" ? ["is", "isNot", "isEmpty", "isNotEmpty"] : TEXT_OPS;
    if (!allowed.includes(c.op)) continue;
    const q = conditionToQuery(c, type, path);
    if (q) condQs.push(q);
  }
  if (condQs.length) and.push(f.logic === "or" ? { $or: condQs } : { $and: condQs });

  const q = String(search || "").trim();
  if (q) {
    const digits = q.replace(/\D/g, "");
    const rx = new RegExp(esc(q), "i");
    const or = [{ name: rx }, { email: rx }, { company: rx }, { city: rx }, { product: rx }, { "remarks.remark": rx }];
    if (digits.length >= 3) or.push({ phone: new RegExp(esc(digits)) });
    and.push({ $or: or });
  }
  return and.length ? { $and: and } : {};
}

// Fields a rep may sort by
const SORTABLE = new Set(["createdAt", "updatedAt", "name", "pipelineChangedAt", "reminder", "lastInteracted", "score", "deal.value", "assignedTo", "source", "product"]);
function buildSort(sort) {
  if (sort && SORTABLE.has(sort.field)) return { [sort.field]: sort.dir === "asc" ? 1 : -1, _id: -1 };
  if (sort && String(sort.field || "").startsWith("cf.")) return { [`customFields.${String(sort.field).slice(3).replace(/[^\w]/g, "")}`]: sort.dir === "asc" ? 1 : -1, _id: -1 };
  return { createdAt: -1, _id: -1 };
}

module.exports = { buildLeadQuery, buildSort, CORE_FIELDS, TEXT_OPS, NUM_OPS, DATE_OPS };
