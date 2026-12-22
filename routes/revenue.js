const router = require("express").Router();
const mongoose = require("mongoose");
const { Lead } = require("../models");
const { auth } = require("../middleware/auth");
const S = require("../services/settings");
const L = require("../services/leadService");
const { dayBounds, dateString } = require("../services/time");

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Pipeline stage that adds computed totals to each lead.
const withTotals = [
  { $addFields: {
    _paid: { $sum: { $map: { input: { $filter: { input: "$deal.installments", as: "i", cond: { $eq: ["$$i.status", "Paid"] } } }, as: "p", in: "$$p.amount" } } },
    _sched: { $sum: "$deal.installments.amount" },
    _overdueAmt: { $sum: { $map: { input: { $filter: { input: "$deal.installments", as: "i", cond: { $and: [{ $eq: ["$$i.status", "Pending"] }, { $lt: ["$$i.dueDate", "$$NOW"] }] } } }, as: "o", in: "$$o.amount" } } },
    _nextDue: { $min: { $map: { input: { $filter: { input: "$deal.installments", as: "i", cond: { $eq: ["$$i.status", "Pending"] } } }, as: "n", in: "$$n.dueDate" } } },
  } },
  { $addFields: { _balance: { $max: [0, { $subtract: ["$deal.value", "$_paid"] }] } } },
];

async function loadScoped(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) { res.status(400).json({ success: false, message: "Invalid id" }); return null; }
  const lead = await Lead.findById(req.params.id);
  if (!lead) { res.status(404).json({ success: false, message: "Lead not found" }); return null; }
  if (req.user.role !== "admin" && lead.assignedTo !== req.user.username) { res.status(403).json({ success: false, message: "Not your lead" }); return null; }
  return lead;
}

// Revenue list: every lead that is in a "won" stage or has a deal value.
router.post("/revenue/query", auth, async (req, res) => {
  try {
    const { search = "", status = "all", assignee = "", from, to, page = 1, limit = 25 } = req.body || {};
    const s = await S.getSettings();
    const wonKeys = S.stageKeysOfType(s, "won");
    const match = { $or: [{ pipeline: { $in: wonKeys } }, { "deal.value": { $gt: 0 } }] };
    const and = [match];
    if (req.user.role !== "admin") and.push({ assignedTo: req.user.username });
    else if (assignee) and.push({ assignedTo: assignee });
    if (search.trim()) { const rx = new RegExp(esc(search.trim()), "i"); and.push({ $or: [{ name: rx }, { phone: new RegExp(esc(search.replace(/\D/g, "") || "~~")) }, { email: rx }, { company: rx }, { product: rx }] }); }
    if (from || to) and.push({ wonAt: { ...(from ? { $gte: dayBounds(from).start } : {}), ...(to ? { $lte: dayBounds(to).end } : {}) } });

    const pipeline = [{ $match: { $and: and } }, ...withTotals];
    if (status === "paid") pipeline.push({ $match: { "deal.value": { $gt: 0 }, _balance: 0 } });
    else if (status === "pending") pipeline.push({ $match: { _balance: { $gt: 0 } } });
    else if (status === "overdue") pipeline.push({ $match: { _overdueAmt: { $gt: 0 } } });
    else if (status === "nodeal") pipeline.push({ $match: { $or: [{ "deal.value": 0 }, { "deal.value": null }] } });

    const lim = Math.min(Number(limit) || 25, 200), pg = Math.max(Number(page) || 1, 1);
    const [r] = await Lead.aggregate([...pipeline, { $facet: {
      rows: [{ $sort: { wonAt: -1, createdAt: -1 } }, { $skip: (pg - 1) * lim }, { $limit: lim },
        { $project: { name: 1, phone: 1, email: 1, assignedTo: 1, product: 1, pipeline: 1, wonAt: 1, "deal.value": 1, "deal.currency": 1, "deal.installments": 1, "deal.notes": 1, paid: "$_paid", balance: "$_balance", overdue: "$_overdueAmt", nextDue: "$_nextDue" } }],
      totals: [{ $group: { _id: null, count: { $sum: 1 }, billed: { $sum: "$deal.value" }, collected: { $sum: "$_paid" }, pending: { $sum: "$_balance" }, overdue: { $sum: "$_overdueAmt" } } }],
    } }]);
    const t = r.totals[0] || { count: 0, billed: 0, collected: 0, pending: 0, overdue: 0 };
    res.json({ success: true, rows: r.rows, total: t.count, page: pg, pages: Math.max(1, Math.ceil(t.count / lim)), totals: { billed: money(t.billed), collected: money(t.collected), pending: money(t.pending), overdue: money(t.overdue) } });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

// Set / replace the deal for a lead.
router.put("/leads/:id/deal", auth, async (req, res) => {
  try {
    const lead = await loadScoped(req, res); if (!lead) return;
    const b = req.body || {};
    const value = Number(b.value);
    if (Number.isNaN(value) || value < 0) return res.status(400).json({ success: false, message: "Deal value must be a number" });
    const existingPaid = new Map((lead.deal?.installments || []).filter((i) => i.status === "Paid").map((i) => [String(i._id), i]));
    const inst = (Array.isArray(b.installments) ? b.installments : []).map((i, idx) => {
      const prev = i._id && existingPaid.get(String(i._id));
      return {
        ...(i._id && mongoose.isValidObjectId(i._id) ? { _id: i._id } : {}),
        number: idx + 1, dueDate: i.dueDate ? new Date(i.dueDate) : null, amount: money(i.amount),
        status: prev ? "Paid" : i.status === "Paid" ? "Paid" : "Pending",
        paidAt: prev ? prev.paidAt : i.status === "Paid" ? new Date(i.paidAt || Date.now()) : null,
        method: i.method || prev?.method || "", reference: i.reference || prev?.reference || "",
      };
    });
    const sum = inst.reduce((a, i) => a + i.amount, 0);
    if (inst.length && sum > value + 0.01) return res.status(400).json({ success: false, message: `Installments (${money(sum)}) exceed the deal value (${money(value)})` });
    lead.deal = { value, currency: b.currency || lead.deal?.currency || "", installments: inst, billedAt: lead.deal?.billedAt || new Date(), notes: b.notes ?? lead.deal?.notes ?? "" };
    await lead.save();
    await L.logActivity({ lead, user: req.user.username, type: "revenue", to: String(value), note: `${inst.length} installment(s)` });
    res.json({ success: true, lead });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post("/leads/:id/deal/installments/:iid/pay", auth, async (req, res) => {
  const lead = await loadScoped(req, res); if (!lead) return;
  const inst = lead.deal.installments.id(req.params.iid);
  if (!inst) return res.status(404).json({ success: false, message: "Installment not found" });
  inst.status = "Paid"; inst.paidAt = req.body.paidAt ? new Date(req.body.paidAt) : new Date();
  inst.method = req.body.method || ""; inst.reference = req.body.reference || "";
  await lead.save();
  await L.logActivity({ lead, user: req.user.username, type: "revenue", from: "Pending", to: "Paid", note: `#${inst.number} ${inst.amount}` });
  res.json({ success: true, lead });
});

router.post("/leads/:id/deal/installments/:iid/unpay", auth, async (req, res) => {
  const lead = await loadScoped(req, res); if (!lead) return;
  const inst = lead.deal.installments.id(req.params.iid);
  if (!inst) return res.status(404).json({ success: false, message: "Installment not found" });
  inst.status = "Pending"; inst.paidAt = null;
  await lead.save();
  res.json({ success: true, lead });
});

// Monthly billed / collected series + splits for charts.
router.get("/revenue/summary", auth, async (req, res) => {
  try {
    const nowStr = dateString();
    const year = Number(req.query.year) || Number(nowStr.slice(0, 4));
    const monthParam = req.query.month ? Number(req.query.month) : 0; // 1..12 or 0 for full year
    const scope = req.user.role === "admin" ? {} : { assignedTo: req.user.username };
    const yStart = dayBounds(`${year}-01-01`).start, yEnd = dayBounds(`${year}-12-31`).end;
    const tz = require("../config/env").timezone;

    let pStart = yStart, pEnd = yEnd;
    if (monthParam >= 1 && monthParam <= 12) {
      const mm = String(monthParam).padStart(2, "0");
      const lastDay = new Date(Date.UTC(year, monthParam, 0)).getUTCDate();
      pStart = dayBounds(`${year}-${mm}-01`).start;
      pEnd = dayBounds(`${year}-${mm}-${String(lastDay).padStart(2, "0")}`).end;
    }

    const wonKeys = S.stageKeysOfType(await S.getSettings(), "won");
    const periodMatch = { ...scope, $or: [{ pipeline: { $in: wonKeys } }, { "deal.value": { $gt: 0 } }], wonAt: { $gte: pStart, $lte: pEnd } };

    const [collected, billed, byProductYear, byRepYear, periodAgg, prevMonthsRaw] = await Promise.all([
      Lead.aggregate([{ $match: { ...scope, "deal.installments.status": "Paid" } }, { $unwind: "$deal.installments" },
        { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: yStart, $lte: yEnd } } },
        { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$deal.installments.paidAt", timezone: tz } }, amount: { $sum: "$deal.installments.amount" } } }]),
      Lead.aggregate([{ $match: { ...scope, "deal.value": { $gt: 0 }, wonAt: { $gte: yStart, $lte: yEnd } } },
        { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$wonAt", timezone: tz } }, amount: { $sum: "$deal.value" }, deals: { $sum: 1 } } }]),
      Lead.aggregate([{ $match: { ...scope, "deal.value": { $gt: 0 }, wonAt: { $gte: yStart, $lte: yEnd } } }, { $group: { _id: { $ifNull: ["$product", ""] }, amount: { $sum: "$deal.value" }, deals: { $sum: 1 } } }, { $sort: { amount: -1 } }, { $limit: 15 }]),
      Lead.aggregate([{ $match: { ...scope, "deal.value": { $gt: 0 }, wonAt: { $gte: yStart, $lte: yEnd } } }, { $group: { _id: "$assignedTo", amount: { $sum: "$deal.value" }, deals: { $sum: 1 } } }, { $sort: { amount: -1 } }]),
      Lead.aggregate([
        { $match: periodMatch },
        ...withTotals,
        { $addFields: { _instCount: { $size: { $ifNull: ["$deal.installments", []] } } } },
        { $facet: {
          kpis: [{ $group: { _id: null, billed: { $sum: "$deal.value" }, paid: { $sum: "$_paid" }, pending: { $sum: "$_balance" }, installments: { $sum: "$_instCount" }, count: { $sum: 1 } } }],
          bySource: [{ $group: { _id: { $ifNull: ["$source", "Unknown"] }, billed: { $sum: "$deal.value" }, paid: { $sum: "$_paid" }, pending: { $sum: "$_balance" }, count: { $sum: 1 } } }, { $sort: { paid: -1, billed: -1 } }],
          byProduct: [{ $group: { _id: { $ifNull: ["$product", "General"] }, billed: { $sum: "$deal.value" }, paid: { $sum: "$_paid" }, pending: { $sum: "$_balance" }, count: { $sum: 1 } } }, { $sort: { billed: -1 } }, { $limit: 10 }],
          byRep: [{ $group: { _id: { $ifNull: ["$assignedTo", "Unassigned"] }, billed: { $sum: "$deal.value" }, paid: { $sum: "$_paid" }, pending: { $sum: "$_balance" }, count: { $sum: 1 } } }, { $sort: { paid: -1, billed: -1 } }],
        } },
      ]),
      (async () => {
        const refMonth = monthParam >= 1 && monthParam <= 12 ? monthParam : Number(nowStr.slice(5, 7));
        const out = [];
        for (let i = 1; i <= 3; i++) {
          const d = new Date(Date.UTC(year, refMonth - 1 - i, 1));
          const py = d.getUTCFullYear();
          const pm = d.getUTCMonth() + 1;
          const pmm = String(pm).padStart(2, "0");
          const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
          const s0 = dayBounds(`${py}-${pmm}-01`).start;
          const e0 = dayBounds(`${py}-${pmm}-${String(last).padStart(2, "0")}`).end;
          const [row] = await Lead.aggregate([
            { $match: { ...scope, $or: [{ pipeline: { $in: wonKeys } }, { "deal.value": { $gt: 0 } }], wonAt: { $gte: s0, $lte: e0 } } },
            ...withTotals,
            { $addFields: { _instCount: { $size: { $ifNull: ["$deal.installments", []] } } } },
            { $group: { _id: null, billed: { $sum: "$deal.value" }, paid: { $sum: "$_paid" }, pending: { $sum: "$_balance" }, installments: { $sum: "$_instCount" } } },
          ]);
          out.push({
            month: `${py}-${pmm}`,
            label: d.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" }),
            billed: money(row?.billed || 0),
            paid: money(row?.paid || 0),
            pending: money(row?.pending || 0),
            installments: row?.installments || 0,
          });
        }
        return out;
      })(),
    ]);

    const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`);
    const cm = Object.fromEntries(collected.map((x) => [x._id, x.amount]));
    const bm = Object.fromEntries(billed.map((x) => [x._id, x]));
    const pAgg = periodAgg[0] || {};
    const k = pAgg.kpis?.[0] || { billed: 0, paid: 0, pending: 0, installments: 0, count: 0 };

    res.json({ success: true, year, month: monthParam,
      kpis: { billed: money(k.billed), paid: money(k.paid), pending: money(k.pending), installments: k.installments || 0, count: k.count || 0 },
      bySource: (pAgg.bySource || []).map((x) => ({ source: x._id || "Unknown", billed: money(x.billed), paid: money(x.paid), pending: money(x.pending), count: x.count })),
      previousMonths: prevMonthsRaw,
      periodByProduct: (pAgg.byProduct || []).map((x) => ({ product: x._id || "General", billed: money(x.billed), paid: money(x.paid), pending: money(x.pending), count: x.count })),
      periodByRep: (pAgg.byRep || []).map((x) => ({ rep: x._id || "Unassigned", billed: money(x.billed), paid: money(x.paid), pending: money(x.pending), count: x.count })),
      monthly: months.map((m) => ({ month: m, collected: money(cm[m] || 0), billed: money(bm[m]?.amount || 0), deals: bm[m]?.deals || 0 })),
      byProduct: byProductYear.map((x) => ({ product: x._id || "—", amount: money(x.amount), deals: x.deals })),
      byRep: byRepYear.map((x) => ({ rep: x._id || "Unassigned", amount: money(x.amount), deals: x.deals })) });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

module.exports = router;
