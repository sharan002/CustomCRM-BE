const router = require("express").Router();
const { Lead, User, Target } = require("../models");
const { auth, requireAdmin } = require("../middleware/auth");
const S = require("../services/settings");
const { dateString, dayBounds, addDays } = require("../services/time");
const { generateStrategy, askStrategist } = require("../services/aiStrategist");

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const delta = (cur, prev) => (prev ? Math.round(((cur - prev) / prev) * 1000) / 10 : null);
const moneyRound = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function computePulse(from, to) {
  const s = await S.getSettings();
  const won = S.stageKeysOfType(s, "won");
  const open = S.stageKeysOfType(s, "open");
  const hotKey = s.temperatures?.[0]?.key || "hot";

  const { start } = dayBounds(from);
  const { end } = dayBounds(to);

  const [created, wonCount, billedAgg, paidAgg, qualifiedCount] = await Promise.all([
    Lead.find({ createdAt: { $gte: start, $lte: end } }).select("createdAt remarks").lean(),
    Lead.countDocuments({ pipeline: { $in: won }, wonAt: { $gte: start, $lte: end } }),
    Lead.aggregate([{ $match: { "deal.value": { $gt: 0 }, wonAt: { $gte: start, $lte: end } } }, { $group: { _id: null, v: { $sum: "$deal.value" }, n: { $sum: 1 } } }]),
    Lead.aggregate([{ $match: { "deal.installments.status": "Paid" } }, { $unwind: "$deal.installments" }, { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: start, $lte: end } } }, { $group: { _id: null, v: { $sum: "$deal.installments.amount" } } }]),
    Lead.countDocuments({ createdAt: { $gte: start, $lte: end }, temperature: hotKey }),
  ]);

  const newEnquiries = created.length;
  const responseTimes = created
    .filter((l) => l.remarks?.length > 0 && l.remarks[0].timestamp)
    .map((l) => Math.max(0, Math.round((new Date(l.remarks[0].timestamp) - new Date(l.createdAt)) / 60000)))
    .sort((a, b) => a - b);
  const medianResponseMins = responseTimes.length ? responseTimes[Math.floor(responseTimes.length / 2)] : null;
  const noRemarkInPeriod = created.filter((l) => !l.remarks || l.remarks.length === 0).length;

  const feesBilled = moneyRound(billedAgg[0]?.v || 0);
  const feesCollected = moneyRound(paidAgg[0]?.v || 0);
  const deals = billedAgg[0]?.n || 0;
  const avgBillValue = deals ? moneyRound(feesBilled / deals) : 0;

  return {
    newEnquiries,
    qualifiedRate: pct(qualifiedCount, newEnquiries),
    enrolmentRate: pct(wonCount, newEnquiries),
    medianResponseMins,
    noRemarkInPeriod,
    feesCollected,
    feesBilled,
    avgBillValue,
    enrolments: wonCount,
    openStages: open.length,
  };
}

router.get("/strategist/overview", auth, requireAdmin, async (req, res) => {
  try {
    const today = dateString();
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? req.query.to : today;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : addDays(to, -6);
    const span = Math.max(1, Math.round((new Date(to) - new Date(from)) / 86400000));
    const prevTo = addDays(from, -1);
    const prevFrom = addDays(prevTo, -span);

    const s = await S.getSettings();
    const open = S.stageKeysOfType(s, "open");
    const staleCutoff = new Date(Date.now() - 15 * 86400000);

    const [cur, prev, unassigned, noRemark, overdueRem, stale, overdueFeesAgg] = await Promise.all([
      computePulse(from, to),
      computePulse(prevFrom, prevTo),
      Lead.countDocuments({ pipeline: { $in: open }, $or: [{ assignedTo: "" }, { assignedTo: null }] }),
      Lead.countDocuments({ pipeline: { $in: open }, remarks: { $size: 0 } }),
      Lead.countDocuments({ pipeline: { $in: open }, reminder: { $lt: new Date(), $ne: null } }),
      Lead.countDocuments({ pipeline: { $in: open }, lastActivityAt: { $lt: staleCutoff } }),
      Lead.aggregate([
        { $match: { "deal.installments.status": "Pending" } },
        { $unwind: "$deal.installments" },
        { $match: { "deal.installments.status": "Pending", "deal.installments.dueDate": { $lt: new Date() } } },
        { $group: { _id: null, v: { $sum: "$deal.installments.amount" }, count: { $sum: 1 } } },
      ]),
    ]);

    const overdueFees = moneyRound(overdueFeesAgg[0]?.v || 0);
    const overdueInst = overdueFeesAgg[0]?.count || 0;

    const watchlist = [
      unassigned > 0 && { title: `${unassigned} open lead(s) have no ${s.labels.rep.toLowerCase()}`, hint: "Assign them so they get a first response.", view: "leads" },
      overdueFees > 0 && { title: `${s.brand.currencySymbol}${overdueFees.toLocaleString()} in overdue fees`, hint: `${overdueInst} installment(s) past their due date.`, view: "revenue" },
      noRemark > 0 && { title: `${noRemark} open lead(s) without any remark`, hint: "No conversation logged with them yet.", view: "leads" },
      overdueRem > 0 && { title: `${overdueRem} overdue follow-up reminder(s)`, hint: "Reminder time has passed on these open leads.", view: "leads" },
      stale > 0 && { title: `${stale} stale lead(s)`, hint: "No pipeline change for 15+ days.", view: "leads" },
    ].filter(Boolean);

    const alerts = [];
    if (noRemark >= 10) alerts.push({ id: "no-remark", title: `${noRemark} open leads have no response yet`, desc: "Leads waiting without any remark.", at: new Date().toISOString() });
    if (prev.newEnquiries > 0 && cur.newEnquiries < prev.newEnquiries * 0.6) {
      alerts.push({ id: "lead-drop", title: `New enquiries dropped ${Math.abs(delta(cur.newEnquiries, prev.newEnquiries) || 0)}% vs previous period`, desc: `${cur.newEnquiries} vs ${prev.newEnquiries} in previous period.`, at: new Date().toISOString() });
    }

    const insights = [
      { category: "acquisition", impact: cur.newEnquiries < prev.newEnquiries ? "high" : "medium", confidence: cur.newEnquiries < 15 ? "low" : "high", title: cur.newEnquiries < prev.newEnquiries ? "Drop in new enquiries" : "New enquiry volume steady", evidence: `New enquiries: ${cur.newEnquiries} vs ${prev.newEnquiries} in previous period.`, nextStep: "Review top performing channels and ad spend." },
      { category: "operations", impact: "medium", confidence: cur.medianResponseMins ? "medium" : "low", title: "First response speed", evidence: `Median first response time is ${cur.medianResponseMins ?? 0} min (${cur.noRemarkInPeriod} uncontacted).`, nextStep: "Prioritize unassigned and uncontacted leads." },
      { category: "revenue", impact: cur.feesCollected < prev.feesCollected ? "high" : "medium", confidence: "high", title: "Fee collections performance", evidence: `Collected ${s.brand.currencySymbol}${cur.feesCollected.toLocaleString()} vs ${s.brand.currencySymbol}${prev.feesCollected.toLocaleString()}.`, nextStep: "Follow up on pending and overdue installments." },
    ];

    const recommendations = [
      { id: "rec-1", title: "Review lead follow-up processes", priority: "critical", status: "open", confidence: "medium", metric: "Median first response time", why: `${noRemark} open leads have no remarks yet.`, action: "Assign uncontacted leads and enforce first-response SLA." },
      ...(overdueFees > 0 ? [{ id: "rec-2", title: "Clear overdue fee installments", priority: "high", status: "open", confidence: "high", metric: "Fees collected", why: `${s.brand.currencySymbol}${overdueFees.toLocaleString()} overdue across ${overdueInst} installments.`, action: "Send payment reminders to pending accounts." }] : []),
    ];

    res.json({
      success: true,
      from,
      to,
      prevFrom,
      prevTo,
      pulse: cur,
      prevPulse: prev,
      deltas: {
        newEnquiries: delta(cur.newEnquiries, prev.newEnquiries),
        qualifiedRate: delta(cur.qualifiedRate, prev.qualifiedRate),
        enrolmentRate: delta(cur.enrolmentRate, prev.enrolmentRate),
        medianResponseMins: delta(cur.medianResponseMins || 0, prev.medianResponseMins || 0),
        feesCollected: delta(cur.feesCollected, prev.feesCollected),
        feesBilled: delta(cur.feesBilled, prev.feesBilled),
        avgBillValue: delta(cur.avgBillValue, prev.avgBillValue),
        enrolments: delta(cur.enrolments, prev.enrolments),
      },
      watchlist,
      alerts,
      insights,
      recommendations,
    });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

router.get("/strategist/crm-data", auth, requireAdmin, async (req, res) => {
  try {
    const today = dateString();
    const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? req.query.to : today;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : addDays(to, -89);
    const { start } = dayBounds(from);
    const { end } = dayBounds(to);

    const s = await S.getSettings();
    const open = S.stageKeysOfType(s, "open");
    const won = S.stageKeysOfType(s, "won");
    const lost = S.stageKeysOfType(s, "lost");
    const hotKey = s.temperatures?.[0]?.key || "hot";
    const staleCutoff = new Date(Date.now() - 15 * 86400000);
    const curMonth = today.slice(0, 7);

    const [openByStage, openByTemp, noRemark, overdueRem, stale, unassigned, reps, targets, periodLeads, wonPaidByRep, byProductAgg, bySourceAgg, lostReasonsAgg] = await Promise.all([
      Lead.aggregate([{ $match: { pipeline: { $in: open } } }, { $group: { _id: "$pipeline", n: { $sum: 1 } } }]),
      Lead.aggregate([{ $match: { pipeline: { $in: open } } }, { $group: { _id: "$temperature", n: { $sum: 1 } } }]),
      Lead.countDocuments({ pipeline: { $in: open }, remarks: { $size: 0 } }),
      Lead.countDocuments({ pipeline: { $in: open }, reminder: { $lt: new Date(), $ne: null } }),
      Lead.countDocuments({ pipeline: { $in: open }, lastActivityAt: { $lt: staleCutoff } }),
      Lead.countDocuments({ pipeline: { $in: open }, $or: [{ assignedTo: "" }, { assignedTo: null }] }),
      User.find({ role: "user", active: { $ne: false } }).select("username").lean(),
      Target.find({ month: curMonth }).lean(),
      Lead.find({ createdAt: { $gte: start, $lte: end } }).select("assignedTo pipeline temperature product source deal.value").lean(),
      Lead.aggregate([
        { $match: { "deal.installments.status": "Paid" } },
        { $unwind: "$deal.installments" },
        { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: start, $lte: end } } },
        { $group: { _id: "$assignedTo", paid: { $sum: "$deal.installments.amount" } } },
      ]),
      Lead.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: { $ifNull: ["$product", "Unknown"] }, enquiries: { $sum: 1 }, qualified: { $sum: { $cond: [{ $eq: ["$temperature", hotKey] }, 1, 0] } }, enrolled: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } }, lost: { $sum: { $cond: [{ $in: ["$pipeline", lost] }, 1, 0] } }, value: { $sum: { $ifNull: ["$deal.value", 0] } } } },
        { $sort: { enquiries: -1 } },
        { $limit: 15 },
      ]),
      Lead.aggregate([
        { $match: { createdAt: { $gte: start, $lte: end } } },
        { $group: { _id: { $ifNull: ["$source", "Unknown"] }, enquiries: { $sum: 1 }, qualified: { $sum: { $cond: [{ $eq: ["$temperature", hotKey] }, 1, 0] } }, enrolled: { $sum: { $cond: [{ $in: ["$pipeline", won] }, 1, 0] } }, lost: { $sum: { $cond: [{ $in: ["$pipeline", lost] }, 1, 0] } }, value: { $sum: { $ifNull: ["$deal.value", 0] } } } },
        { $sort: { enquiries: -1 } },
        { $limit: 15 },
      ]),
      Lead.aggregate([
        { $match: { pipeline: { $in: lost } } },
        { $group: { _id: { $ifNull: ["$lostReason", "No reason recorded"] }, n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 8 },
      ]),
    ]);

    const openTotal = openByStage.reduce((sum, x) => sum + x.n, 0);
    const paidMap = Object.fromEntries(wonPaidByRep.map((x) => [x._id, moneyRound(x.paid)]));
    const targetMap = Object.fromEntries(targets.map((t) => [t.user, t]));

    const repPerf = reps.map((r) => {
      const mine = periodLeads.filter((l) => l.assignedTo === r.username);
      const enrolled = mine.filter((l) => won.includes(l.pipeline)).length;
      const paid = paidMap[r.username] || 0;
      const tgt = targetMap[r.username]?.revenue || 0;
      return {
        rep: r.username,
        newLeads: mine.length,
        enrolled,
        enrolRate: pct(enrolled, mine.length),
        feesPaid: paid,
        target: tgt,
        targetPct: tgt ? Math.round((paid / tgt) * 100) : null,
      };
    }).sort((a, b) => b.feesPaid - a.feesPaid || b.newLeads - a.newLeads);

    // 6-month trend
    const monthlyTrend = [];
    const [cy, cm] = today.split("-").map(Number);
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(cy, cm - 1 - i, 1));
      const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      const ms = dayBounds(`${ym}-01`).start;
      const me = dayBounds(`${ym}-${String(last).padStart(2, "0")}`).end;
      const [enq, paidM] = await Promise.all([
        Lead.countDocuments({ createdAt: { $gte: ms, $lte: me } }),
        Lead.aggregate([
          { $match: { "deal.installments.status": "Paid" } },
          { $unwind: "$deal.installments" },
          { $match: { "deal.installments.status": "Paid", "deal.installments.paidAt": { $gte: ms, $lte: me } } },
          { $group: { _id: null, v: { $sum: "$deal.installments.amount" } } },
        ]),
      ]);
      monthlyTrend.push({ month: ym.slice(2), enquiries: enq, feesPaid: moneyRound(paidM[0]?.v || 0) });
    }

    res.json({
      success: true,
      from,
      to,
      pipelineHealth: {
        openLeads: openTotal,
        noRemark,
        overdueReminders: overdueRem,
        stale,
        unassigned,
        byStage: s.stages.filter((st) => st.type === "open").map((st) => ({ label: st.label, count: openByStage.find((x) => x._id === st.key)?.n || 0 })),
        byTemp: s.temperatures.map((tp) => ({ label: tp.label, color: tp.color, count: openByTemp.find((x) => x._id === tp.key)?.n || 0 })),
      },
      monthlyTrend,
      repPerf,
      byProduct: byProductAgg.map((x) => ({
        name: x._id || "Unknown",
        enquiries: x.enquiries,
        qualifiedPct: pct(x.qualified, x.enquiries),
        enrolled: x.enrolled,
        enrolPct: pct(x.enrolled, x.enquiries),
        lostPct: pct(x.lost, x.enquiries),
        fees: moneyRound(x.value),
      })),
      bySource: bySourceAgg.map((x) => ({
        name: x._id || "Unknown",
        enquiries: x.enquiries,
        qualifiedPct: pct(x.qualified, x.enquiries),
        enrolled: x.enrolled,
        enrolPct: pct(x.enrolled, x.enquiries),
        lostPct: pct(x.lost, x.enquiries),
        fees: moneyRound(x.value),
      })),
      lostReasons: lostReasonsAgg.map((x) => ({ reason: x._id || "No reason recorded", count: x.n })),
    });
  } catch (e) { console.error(e); res.status(500).json({ success: false, message: e.message }); }
});

router.post("/strategist/ask", auth, requireAdmin, async (req, res) => {
  try {
    const question = String(req.body.question || "").trim();
    if (!question) return res.status(400).json({ success: false, message: "Question is required" });
    const today = dateString();
    const pulse = await computePulse(addDays(today, -29), today);
    const answer = await askStrategist(question, { pulse, businessProfile: req.body.businessProfile || {} });
    res.json({ success: true, answer });
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});

router.post("/strategist/strategy/generate", auth, requireAdmin, async (req, res) => {
  try {
    const today = dateString();
    const kpis = await computePulse(addDays(today, -89), today);
    const strategy = await generateStrategy({
      businessProfile: req.body.businessProfile || {},
      kpis,
      goals: req.body.goals || [],
    });
    res.json({ success: true, strategy, generatedAt: new Date().toISOString() });
  } catch (e) { res.status(e.status || 500).json({ success: false, message: e.message }); }
});

module.exports = router;
