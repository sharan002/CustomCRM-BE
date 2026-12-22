const router = require("express").Router();
const { Lead, User, Activity, Target } = require("../models");
const { auth, requireAdmin } = require("../middleware/auth");
const S = require("../services/settings");
const ai = require("../services/ai");
const env = require("../config/env");
const { dateString, dayBounds, addDays } = require("../services/time");

const scopeOf = (req) => (req.user.role === "admin" ? {} : { assignedTo: req.user.username });
const actScopeOf = (req) => (req.user.role === "admin" ? {} : { user: req.user.username });
const toMap = (rows, f = (x) => x.n) => Object.fromEntries(rows.map((r) => [r._id ?? "", f(r)]));
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

// ── Dashboard ───────────────────────────────────────────────────────────────
router.post("/dashboard", auth, async (req, res) => {
  try {
    const s = await S.getSettings();
    const scope = scopeOf(req);
    const today = dateString();
    const { start: todayStart, end: todayEnd } = dayBounds(today);
    const monthStart = dayBounds(today.slice(0, 8) + "01").start;
    const open = S.stageKeysOfType(s, "open"), won = S.stageKeysOfType(s, "won"), lost = S.stageKeysOfType(s, "lost");

    const { range = "all", startDate = "", endDate = "", counselor = "", tab = "all" } = req.body || {};
    const filter = { ...scope };
    if (req.user.role === "admin" && counselor) filter.assignedTo = counselor;

    const ymdOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
    if (range === "custom" && (ymdOk(startDate) || ymdOk(endDate))) {
      filter.createdAt = {};
      if (ymdOk(startDate)) filter.createdAt.$gte = dayBounds(startDate).start;
      if (ymdOk(endDate)) filter.createdAt.$lte = dayBounds(endDate).end;
    } else if (range === "today") {
      filter.createdAt = { $gte: todayStart, $lte: todayEnd };
    } else if (range === "yesterday") {
      const y = addDays(today, -1);
      filter.createdAt = { $gte: dayBounds(y).start, $lte: dayBounds(y).end };
    } else if (range === "this_week") {
      const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
      filter.createdAt = { $gte: dayBounds(addDays(today, -dow)).start, $lte: todayEnd };
    } else if (range === "last_week") {
      const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
      const lastSat = addDays(today, -(dow + 1));
      const lastSun = addDays(lastSat, -6);
      filter.createdAt = { $gte: dayBounds(lastSun).start, $lte: dayBounds(lastSat).end };
    } else if (range === "7d") {
      filter.createdAt = { $gte: dayBounds(addDays(today, -6)).start, $lte: todayEnd };
    } else if (range === "28d") {
      filter.createdAt = { $gte: dayBounds(addDays(today, -27)).start, $lte: todayEnd };
    } else if (range === "30d") {
      filter.createdAt = { $gte: dayBounds(addDays(today, -29)).start, $lte: todayEnd };
    } else if (range === "month") {
      filter.createdAt = { $gte: monthStart, $lte: todayEnd };
    } else if (range === "last_month") {
      const [yy, mm] = today.split("-").map(Number);
      const prevEnd = new Date(Date.UTC(yy, mm - 1, 0));
      const prevStart = new Date(Date.UTC(prevEnd.getUTCFullYear(), prevEnd.getUTCMonth(), 1));
      const fmt = (d) => d.toISOString().slice(0, 10);
      filter.createdAt = { $gte: dayBounds(fmt(prevStart)).start, $lte: dayBounds(fmt(prevEnd)).end };
    }

    if (tab === "reminders") filter.reminder = { $ne: null };
    else if (tab === "unassigned") filter.$or = [{ assignedTo: "" }, { assignedTo: null }];
    else if (tab === "noRemarks") filter.remarks = { $size: 0 };
    else if (tab === "won") filter.pipeline = { $in: won };
    else if (tab === "lost") filter.pipeline = { $in: lost };

    const [agg] = await Lead.aggregate([{ $match: filter }, { $facet: {
      total: [{ $count: "n" }],
      today: [{ $match: { createdAt: { $gte: todayStart, $lte: todayEnd } } }, { $count: "n" }],
      month: [{ $match: { createdAt: { $gte: monthStart } } }, { $count: "n" }],
      byStage: [{ $group: { _id: "$pipeline", n: { $sum: 1 } } }],
      byTemperature: [{ $match: { pipeline: { $in: open } } }, { $group: { _id: "$temperature", n: { $sum: 1 } } }],
      bySource: [{ $group: { _id: "$source", n: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } } } }, { $sort: { n: -1 } }, { $limit: 10 }],
      byProduct: [{ $match: { product: { $nin: ["", null] } } }, { $group: { _id: "$product", n: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } } } }, { $sort: { n: -1 } }, { $limit: 5 }],
      matrix: [{ $group: { _id: { stage: "$pipeline", temp: { $ifNull: ["$temperature", ""] } }, n: { $sum: 1 }, noRemarks: { $sum: { $cond: [{ $eq: [{ $size: { $ifNull: ["$remarks", []] } }, 0] }, 1, 0] } } } }],
      responded: [{ $match: { "remarks.0": { $exists: true } } }, { $count: "n" }],
      qualified: [{ $match: { pipeline: { $in: won } } }, { $count: "n" }],
      wonMonth: [{ $match: { pipeline: { $in: won }, wonAt: { $gte: monthStart } } }, { $group: { _id: null, n: { $sum: 1 }, value: { $sum: "$deal.value" } } }],
      unassigned: [{ $match: { $or: [{ assignedTo: "" }, { assignedTo: null }] } }, { $count: "n" }],
      noRemarks: [{ $match: { pipeline: { $in: open }, remarks: { $size: 0 } } }, { $count: "n" }],
      overdue: [{ $match: { pipeline: { $in: open }, reminder: { $lt: new Date(), $ne: null } } }, { $count: "n" }],
      dueToday: [{ $match: { pipeline: { $in: open }, reminder: { $gte: todayStart, $lte: todayEnd } } }, { $count: "n" }],
      trend: [{ $match: { createdAt: { $gte: dayBounds(addDays(today, -13)).start } } }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: env.timezone } }, n: { $sum: 1 } } }],
    } }]);

    const reminders = await Lead.find({ ...filter, pipeline: { $in: open }, reminder: { $ne: null, $lte: todayEnd } })
      .sort({ reminder: 1 }).limit(15).select("name phone pipeline reminder reminderNote assignedTo product temperature").lean();
    const recent = await Lead.find(filter).sort({ createdAt: -1 }).limit(8).select("name phone pipeline source product assignedTo createdAt temperature").lean();

    let team = [];
    let counselors = [];
    if (req.user.role === "admin") {
      const reps = await User.find({ role: "user", active: { $ne: false } }).select("username").lean();
      counselors = reps.map((r) => r.username);
      const rows = await Lead.aggregate([{ $match: { assignedTo: { $in: counselors } } }, { $group: {
        _id: "$assignedTo", leads: { $sum: 1 },
        open: { $sum: { $cond: [{ $in: ["$pipeline", open] }, 1, 0] } },
        won: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } },
        overdue: { $sum: { $cond: [{ $and: [{ $in: ["$pipeline", open] }, { $lt: ["$reminder", new Date()] }, { $ne: ["$reminder", null] }] }, 1, 0] } },
      } }]);
      const acts = await Activity.aggregate([{ $match: { at: { $gte: todayStart, $lte: todayEnd }, type: "remark" } }, { $group: { _id: "$user", n: { $sum: 1 } } }]);
      const am = toMap(acts);
      const rm = Object.fromEntries(rows.map((r) => [r._id, r]));
      team = reps.map((r) => ({ rep: r.username, leads: rm[r.username]?.leads || 0, open: rm[r.username]?.open || 0, won: rm[r.username]?.won || 0, overdue: rm[r.username]?.overdue || 0, remarksToday: am[r.username] || 0 }))
        .sort((a, b) => b.won - a.won || b.leads - a.leads);
    }

    res.json({ success: true,
      totals: { leads: agg.total[0]?.n || 0, today: agg.today[0]?.n || 0, thisMonth: agg.month[0]?.n || 0, unassigned: agg.unassigned[0]?.n || 0,
        noRemarks: agg.noRemarks[0]?.n || 0, overdue: agg.overdue[0]?.n || 0, dueToday: agg.dueToday[0]?.n || 0,
        responded: agg.responded[0]?.n || 0, qualified: agg.qualified[0]?.n || 0,
        wonThisMonth: agg.wonMonth[0]?.n || 0, revenueThisMonth: agg.wonMonth[0]?.value || 0 },
      byStage: toMap(agg.byStage), byTemperature: toMap(agg.byTemperature),
      bySource: agg.bySource.map((x) => ({ source: x._id || "Unknown", leads: x.n, won: x.won, conversion: pct(x.won, x.n) })),
      byProduct: agg.byProduct.map((x) => ({ product: x._id || "General", leads: x.n, won: x.won })),
      matrix: agg.matrix,
      counselors,
      trend: Array.from({ length: 14 }, (_, i) => { const d = addDays(today, i - 13); return { date: d, leads: toMap(agg.trend)[d] || 0 }; }),
      reminders, recent, team });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

// ── Daily report (per rep for one day) ──────────────────────────────────────
async function dailyRows(req, date) {
  const s = await S.getSettings();
  const { start, end } = dayBounds(date);
  const open = S.stageKeysOfType(s, "open"), won = S.stageKeysOfType(s, "won");
  const reps = await User.find({ role: "user", active: { $ne: false }, ...(req.user.role === "admin" ? {} : { username: req.user.username }) }).select("username").lean();
  const names = reps.map((r) => r.username);

  const [acts, created, snapshot, targets] = await Promise.all([
    Activity.aggregate([{ $match: { at: { $gte: start, $lte: end }, user: { $in: names } } }, { $group: { _id: { u: "$user", t: "$type" }, n: { $sum: 1 }, leads: { $addToSet: "$lead" } } }]),
    Lead.aggregate([{ $match: { assignedTo: { $in: names }, createdAt: { $gte: start, $lte: end } } }, { $group: { _id: "$assignedTo", n: { $sum: 1 } } }]),
    Lead.aggregate([{ $match: { assignedTo: { $in: names }, pipeline: { $in: open } } }, { $group: {
      _id: "$assignedTo", open: { $sum: 1 },
      noRemarks: { $sum: { $cond: [{ $eq: [{ $size: { $ifNull: ["$remarks", []] } }, 0] }, 1, 0] } },
      overdue: { $sum: { $cond: [{ $and: [{ $ne: ["$reminder", null] }, { $lt: ["$reminder", end] }] }, 1, 0] } },
      stale: { $sum: { $cond: [{ $lt: ["$lastActivityAt", new Date(end.getTime() - 3 * 86400000)] }, 1, 0] } },
    } }]),
    Target.find({ month: date.slice(0, 7), user: { $in: names } }).lean(),
  ]);
  const a = {}; for (const r of acts) { (a[r._id.u] ||= {})[r._id.t] = { n: r.n, leads: r.leads.length }; }
  const cm = toMap(created), sm = Object.fromEntries(snapshot.map((x) => [x._id, x])), tm = Object.fromEntries(targets.map((t) => [t.user, t]));

  // month-to-date wins for target progress
  const mStart = dayBounds(date.slice(0, 8) + "01").start;
  const mWins = await Lead.aggregate([{ $match: { assignedTo: { $in: names }, pipeline: { $in: won }, wonAt: { $gte: mStart, $lte: end } } }, { $group: { _id: "$assignedTo", n: { $sum: 1 }, value: { $sum: "$deal.value" } } }]);
  const wm = Object.fromEntries(mWins.map((x) => [x._id, x]));

  return names.map((u) => ({
    rep: u, newLeads: cm[u] || 0,
    remarks: a[u]?.remark?.n || 0, leadsWorked: a[u]?.remark?.leads || 0,
    stageChanges: a[u]?.stage_change?.n || 0, messages: a[u]?.message?.n || 0, remindersSet: a[u]?.reminder?.n || 0, revenueUpdates: a[u]?.revenue?.n || 0,
    openLeads: sm[u]?.open || 0, noRemarks: sm[u]?.noRemarks || 0, overdue: sm[u]?.overdue || 0, stale: sm[u]?.stale || 0,
    monthWins: wm[u]?.n || 0, monthRevenue: wm[u]?.value || 0, target: tm[u] || null,
  }));
}

router.get("/reports/daily", auth, async (req, res) => {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : dateString();
    const rows = await dailyRows(req, date);
    const totals = rows.reduce((t, r) => { for (const k of ["newLeads", "remarks", "stageChanges", "messages", "remindersSet", "openLeads", "noRemarks", "overdue", "stale"]) t[k] = (t[k] || 0) + r[k]; return t; }, {});
    res.json({ success: true, date, rows, totals });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

router.get("/reports/monthly", auth, async (req, res) => {
  try {
    const nowStr = dateString();
    const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : nowStr.slice(0, 7);
    const [yy, mm] = month.split("-").map(Number);
    const lastDay = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    const mStart = dayBounds(`${month}-01`).start;
    const mEnd = dayBounds(`${month}-${String(lastDay).padStart(2, "0")}`).end;

    const s = await S.getSettings();
    const won = S.stageKeysOfType(s, "won");
    const reps = await User.find({ role: "user", active: { $ne: false }, ...(req.user.role === "admin" ? {} : { username: req.user.username }) }).select("username").lean();
    const names = reps.map((r) => r.username);

    const [newLeadsAgg, remarksAgg, billedAgg, paidAgg, targets, wonBySource, wonByProduct, wonCount] = await Promise.all([
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, createdAt: { $gte: mStart, $lte: mEnd } } }, { $group: { _id: "$assignedTo", n: { $sum: 1 } } }]),
      Activity.aggregate([{ $match: { user: { $in: names }, type: "remark", at: { $gte: mStart, $lte: mEnd } } }, { $group: { _id: "$user", n: { $sum: 1 } } }]),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, "deal.value": { $gt: 0 }, wonAt: { $gte: mStart, $lte: mEnd } } }, { $group: { _id: "$assignedTo", billed: { $sum: "$deal.value" }, deals: { $sum: 1 } } }]),
      Lead.aggregate([
        { $match: { assignedTo: { $in: names }, "deal.installments.status": "Paid" } },
        { $unwind: "$deal.installments" },
        { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: mStart, $lte: mEnd } } },
        { $group: { _id: "$assignedTo", paid: { $sum: "$deal.installments.amount" } } },
      ]),
      Target.find({ month, user: { $in: names } }).lean(),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, pipeline: { $in: won }, wonAt: { $gte: mStart, $lte: mEnd } } }, { $group: { _id: { $ifNull: ["$source", "Unknown"] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, pipeline: { $in: won }, wonAt: { $gte: mStart, $lte: mEnd } } }, { $group: { _id: { $ifNull: ["$product", "General"] }, n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
      Lead.aggregate([
        { $match: { assignedTo: { $in: names }, pipeline: { $in: won }, wonAt: { $gte: mStart, $lte: mEnd } } },
        { $group: { _id: { $cond: [{ $gt: [{ $size: { $ifNull: ["$remarks", []] } }, 0] }, "Responded", "Qualified"] }, n: { $sum: 1 } } },
      ]),
    ]);

    const nm = toMap(newLeadsAgg);
    const rm = toMap(remarksAgg);
    const bm = Object.fromEntries(billedAgg.map((x) => [x._id, x]));
    const pm = toMap(paidAgg, (x) => x.paid);
    const tm = Object.fromEntries(targets.map((t) => [t.user, t]));

    const rows = names.map((u) => ({
      rep: u,
      newLeads: nm[u] || 0,
      remarks: rm[u] || 0,
      billed: Math.round((bm[u]?.billed || 0) * 100) / 100,
      deals: bm[u]?.deals || 0,
      paid: Math.round((pm[u] || 0) * 100) / 100,
      target: tm[u] || null,
    }));

    const totals = rows.reduce(
      (acc, r) => ({
        reps: acc.reps + 1,
        newLeads: acc.newLeads + r.newLeads,
        remarks: acc.remarks + r.remarks,
        billed: Math.round((acc.billed + r.billed) * 100) / 100,
        paid: Math.round((acc.paid + r.paid) * 100) / 100,
      }),
      { reps: 0, newLeads: 0, remarks: 0, billed: 0, paid: 0 }
    );

    res.json({
      success: true,
      month,
      totals,
      rows,
      enrolledBySource: wonBySource.map((x) => ({ label: x._id || "Unknown", value: x.n })),
      enrolledByProduct: wonByProduct.map((x) => ({ label: x._id || "General", value: x.n })),
      enrolledQualifiedVsResponded: wonCount.map((x) => ({ label: x._id, value: x.n })),
    });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

// What one rep did on one day (drill-down)
router.get("/reports/daily/:rep", auth, async (req, res) => {
  if (req.user.role !== "admin" && req.params.rep !== req.user.username) return res.status(403).json({ success: false, message: "Not allowed" });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : dateString();
  const { start, end } = dayBounds(date);
  const items = await Activity.find({ user: req.params.rep, at: { $gte: start, $lte: end } }).sort({ at: -1 }).limit(500).lean();
  res.json({ success: true, date, items });
});

// ── Targets ─────────────────────────────────────────────────────────────────
router.get("/reports/targets", auth, async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : dateString().slice(0, 7);
  const q = { month, ...(req.user.role === "admin" ? {} : { user: req.user.username }) };
  res.json({ success: true, month, targets: await Target.find(q).lean() });
});
router.put("/reports/targets", auth, requireAdmin, async (req, res) => {
  const { user, month, leads = 0, wins = 0, revenue = 0 } = req.body || {};
  if (!user || !/^\d{4}-\d{2}$/.test(month || "")) return res.status(400).json({ success: false, message: "user and month (YYYY-MM) are required" });
  const t = await Target.findOneAndUpdate({ user, month }, { $set: { leads: Number(leads) || 0, wins: Number(wins) || 0, revenue: Number(revenue) || 0 } }, { upsert: true, new: true });
  res.json({ success: true, target: t });
});

// ── Statistics (period) ─────────────────────────────────────────────────────
async function periodStats(req, from, to) {
  const s = await S.getSettings();
  const scope = scopeOf(req);
  const { start } = dayBounds(from), { end } = dayBounds(to);
  const won = S.stageKeysOfType(s, "won"), lost = S.stageKeysOfType(s, "lost"), junk = S.stageKeysOfType(s, "junk");
  const created = { ...scope, createdAt: { $gte: start, $lte: end } };

  const [series, bySource, byProduct, byRep, funnel, byTemp, activityByDay, wonSeries, revenue] = await Promise.all([
    Lead.aggregate([{ $match: created }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: env.timezone } }, n: { $sum: 1 } } }]),
    Lead.aggregate([{ $match: created }, { $group: { _id: "$source", leads: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } }, lost: { $sum: { $cond: [{ $in: ["$pipeline", [...lost, ...junk]] }, 1, 0] } } } }, { $sort: { leads: -1 } }]),
    Lead.aggregate([{ $match: created }, { $group: { _id: "$product", leads: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } } } }, { $sort: { leads: -1 } }, { $limit: 15 }]),
    Lead.aggregate([{ $match: created }, { $group: { _id: "$assignedTo", leads: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } }, value: { $sum: { $cond: [{ $in: ["$pipeline", won] }, "$deal.value", 0] } } } }, { $sort: { leads: -1 } }]),
    Lead.aggregate([{ $match: created }, { $group: { _id: "$pipeline", n: { $sum: 1 } } }]),
    Lead.aggregate([{ $match: created }, { $group: { _id: "$temperature", n: { $sum: 1 } } }]),
    Activity.aggregate([{ $match: { ...actScopeOf(req), at: { $gte: start, $lte: end }, type: { $in: ["remark", "stage_change", "message"] } } }, { $group: { _id: { d: { $dateToString: { format: "%Y-%m-%d", date: "$at", timezone: env.timezone } }, t: "$type" }, n: { $sum: 1 } } }]),
    Lead.aggregate([{ $match: { ...scope, wonAt: { $gte: start, $lte: end } } }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$wonAt", timezone: env.timezone } }, n: { $sum: 1 }, value: { $sum: "$deal.value" } } }]),
    Lead.aggregate([{ $match: { ...scope, "deal.installments.status": "Paid" } }, { $unwind: "$deal.installments" }, { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: start, $lte: end } } }, { $group: { _id: null, collected: { $sum: "$deal.installments.amount" } } }]),
  ]);

  const sm = toMap(series), wm = Object.fromEntries(wonSeries.map((x) => [x._id, x]));
  const am = {}; for (const r of activityByDay) (am[r._id.d] ||= {})[r._id.t] = r.n;
  const days = []; for (let d = from, i = 0; d <= to && i < 400; d = addDays(d, 1), i++) days.push(d);
  const total = series.reduce((t, x) => t + x.n, 0);
  const wonTotal = bySource.reduce((t, x) => t + x.won, 0);
  const fm = toMap(funnel);
  return {
    from, to,
    summary: { leads: total, won: wonTotal, conversion: pct(wonTotal, total), revenueBilled: wonSeries.reduce((t, x) => t + (x.value || 0), 0), revenueCollected: revenue[0]?.collected || 0 },
    daily: days.map((d) => ({ date: d, leads: sm[d] || 0, won: wm[d]?.n || 0, remarks: am[d]?.remark || 0, stageChanges: am[d]?.stage_change || 0, messages: am[d]?.message || 0 })),
    bySource: bySource.map((x) => ({ source: x._id || "Unknown", leads: x.leads, won: x.won, lost: x.lost, conversion: pct(x.won, x.leads) })),
    byProduct: byProduct.map((x) => ({ product: x._id || "—", leads: x.leads, won: x.won, conversion: pct(x.won, x.leads) })),
    byRep: byRep.map((x) => ({ rep: x._id || "Unassigned", leads: x.leads, won: x.won, conversion: pct(x.won, x.leads), revenue: x.value || 0 })),
    funnel: s.stages.map((st) => ({ key: st.key, label: st.label, color: st.color, type: st.type, count: fm[st.key] || 0 })),
    byTemperature: s.temperatures.map((t) => ({ key: t.key, label: t.label, color: t.color, count: toMap(byTemp)[t.key] || 0 })),
  };
}

router.get("/reports/period", auth, async (req, res) => {
  try {
    const today = dateString();
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? req.query.to : today;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : addDays(to, -29);
    res.json({ success: true, ...(await periodStats(req, from, to)) });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

// ── AI commentary & Q&A (prompts editable in-place) ─────────────────────────
router.post("/reports/ai-commentary", auth, requireAdmin, async (req, res) => {
  try {
    const to = req.body.to || dateString(); const from = req.body.from || addDays(to, -6);
    const stats = await periodStats(req, from, to);
    const daily = await dailyRows(req, to);
    const text = await ai.chat([
      { role: "system", content: await S.getPrompt("dailyReport", { period: `${from} to ${to}` }) },
      { role: "user", content: JSON.stringify({ period: stats.summary, bySource: stats.bySource, byRep: stats.byRep, today: daily }).slice(0, 12000) },
    ], { maxTokens: 700 });
    res.json({ success: true, commentary: text });
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});

router.post("/statistics/ask", auth, async (req, res) => {
  try {
    const question = String(req.body.question || "").trim();
    if (!question) return res.status(400).json({ success: false, message: "Ask a question" });
    const to = req.body.to || dateString(); const from = req.body.from || addDays(to, -29);
    const stats = await periodStats(req, from, to);
    const answer = await ai.chat([
      { role: "system", content: await S.getPrompt("statisticsInsights") },
      { role: "user", content: `QUESTION: ${question}\n\nCRM STATISTICS (${from} → ${to}):\n${JSON.stringify(stats).slice(0, 14000)}` },
    ], { maxTokens: 600 });
    res.json({ success: true, answer });
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});

// ── AI Weekly / Monthly Period Report (Masterbot style) ─────────────────────
router.post("/reports/ai-period", auth, async (req, res) => {
  try {
    const mode = req.body.mode === "monthly" ? "monthly" : "weekly";
    const today = dateString();
    const daysSpan = mode === "monthly" ? 29 : 6;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.body.to || "") ? req.body.to : today;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.body.from || "") ? req.body.from : addDays(to, -daysSpan);
    const prevTo = addDays(from, -1);
    const prevFrom = addDays(prevTo, -daysSpan);

    const { start } = dayBounds(from);
    const { end } = dayBounds(to);
    const { start: pStart } = dayBounds(prevFrom);
    const { end: pEnd } = dayBounds(prevTo);

    const s = await S.getSettings();
    const won = S.stageKeysOfType(s, "won");
    const open = S.stageKeysOfType(s, "open");
    const hotKey = s.temperatures?.[0]?.key || "hot";

    const reps = await User.find({
      role: "user",
      active: { $ne: false },
      ...(req.user.role === "admin" ? {} : { username: req.user.username }),
    }).select("username").lean();
    const names = reps.map((r) => r.username);

    const [createdLeads, wonLeads, billedCur, billedPrev, paidCur, paidPrev, hotLeads, upcomingInst] = await Promise.all([
      Lead.find({ assignedTo: { $in: names }, createdAt: { $gte: start, $lte: end } }).select("assignedTo name product pipeline remarks temperature").lean(),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, pipeline: { $in: won }, wonAt: { $gte: start, $lte: end } } }, { $group: { _id: "$assignedTo", n: { $sum: 1 } } }]),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, "deal.value": { $gt: 0 }, wonAt: { $gte: start, $lte: end } } }, { $group: { _id: "$assignedTo", v: { $sum: "$deal.value" } } }]),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, "deal.value": { $gt: 0 }, wonAt: { $gte: pStart, $lte: pEnd } } }, { $group: { _id: "$assignedTo", v: { $sum: "$deal.value" } } }]),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, "deal.installments.status": "Paid" } }, { $unwind: "$deal.installments" }, { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: start, $lte: end } } }, { $group: { _id: "$assignedTo", v: { $sum: "$deal.installments.amount" } } }]),
      Lead.aggregate([{ $match: { assignedTo: { $in: names }, "deal.installments.status": "Paid" } }, { $unwind: "$deal.installments" }, { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: pStart, $lte: pEnd } } }, { $group: { _id: "$assignedTo", v: { $sum: "$deal.installments.amount" } } }]),
      Lead.find({ assignedTo: { $in: names }, pipeline: { $in: open }, temperature: hotKey }).select("assignedTo name product pipeline remarks").limit(200).lean(),
      Lead.find({ assignedTo: { $in: names }, "deal.installments.status": "Pending" }).select("assignedTo name product deal.installments").limit(200).lean(),
    ]);

    const wonMap = toMap(wonLeads);
    const bcMap = toMap(billedCur, (x) => x.v);
    const bpMap = toMap(billedPrev, (x) => x.v);
    const pcMap = toMap(paidCur, (x) => x.v);
    const ppMap = toMap(paidPrev, (x) => x.v);

    const reports = await Promise.all(names.map(async (rep) => {
      const mine = createdLeads.filter((l) => l.assignedTo === rep);
      const newLeads = mine.length;
      const noContactCount = mine.filter((l) => !l.remarks || l.remarks.length === 0).length;
      const notContactedPct = newLeads ? Math.round((noContactCount / newLeads) * 100) : 0;
      const enrolled = wonMap[rep] || 0;
      const curB = bcMap[rep] || 0;
      const prevB = bpMap[rep] || 0;
      const curP = pcMap[rep] || 0;
      const prevP = ppMap[rep] || 0;

      const hotNotEnrolled = hotLeads.filter((l) => l.assignedTo === rep).slice(0, 6).map((l) => ({
        userName: l.name || "Unknown",
        course: l.product || "—",
        status: S.findStage(s, l.pipeline)?.label || l.pipeline,
        lastRemark: l.remarks?.[l.remarks.length - 1]?.remark || "No remarks yet",
      }));

      const respondedAfterFollowUp = mine.filter((l) => (l.remarks?.length || 0) >= 2).slice(0, 6).map((l) => ({
        userName: l.name || "Unknown",
        course: l.product || "—",
        status: S.findStage(s, l.pipeline)?.label || l.pipeline,
      }));

      const instList = [];
      for (const l of upcomingInst.filter((x) => x.assignedTo === rep)) {
        for (const inst of l.deal?.installments || []) {
          if (inst.status === "Pending" && inst.dueDate) {
            instList.push({ userName: l.name || "Unknown", course: l.product || "—", amount: inst.amount || 0, dueDate: inst.dueDate });
          }
        }
      }
      instList.sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());
      const upcomingPayments = { totalAmount: instList.reduce((sum, x) => sum + x.amount, 0), count: instList.length };

      let aiSummary = `${rep} handled ${newLeads} new ${s.labels.leads.toLowerCase()} with ${enrolled} ${s.labels.purchased.toLowerCase()} (${notContactedPct}% uncontacted).`;
      let likelyToConfirm = hotNotEnrolled.length ? `${hotNotEnrolled.length} hot lead(s) in pipeline ready for follow-up.` : "No hot leads pending confirmation.";

      if (req.body.generateAi) {
        try {
          const text = await ai.chat([
            { role: "system", content: "Summarize this sales rep's period performance in 2 concise sentences, then on a new line write 'Likely to confirm:' followed by 1 sentence." },
            { role: "user", content: JSON.stringify({ rep, from, to, newLeads, enrolled, noContactCount, curB, curP, hotCount: hotNotEnrolled.length, upcomingCount: instList.length }) },
          ], { maxTokens: 180 });
          const parts = text.split(/Likely to confirm:/i);
          aiSummary = parts[0]?.trim() || aiSummary;
          if (parts[1]?.trim()) likelyToConfirm = parts[1].trim();
        } catch {}
      }

      return {
        _id: `${rep}-${from}-${to}`,
        counsellor: rep,
        periodStart: from,
        periodEnd: to,
        generatedAt: new Date().toISOString(),
        metrics: {
          newLeads,
          enrolled,
          noContactCount,
          notContactedPct,
          thisFees: { totalBilled: curB, totalPaid: curP },
          prevFees: { totalBilled: prevB, totalPaid: prevP },
          billedPct: prevB ? Math.round(((curB - prevB) / prevB) * 100) : null,
          paidPct: prevP ? Math.round(((curP - prevP) / prevP) * 100) : null,
          upcomingPayments,
        },
        aiSummary,
        likelyToConfirm,
        hotNotEnrolled,
        respondedAfterFollowUp,
        upcomingInstallments: instList.slice(0, 8),
      };
    }));

    res.json({ success: true, mode, from, to, reports });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

module.exports = router;
