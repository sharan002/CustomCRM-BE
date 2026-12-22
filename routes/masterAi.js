const crypto = require("crypto");
const mongoose = require("mongoose");
const router = require("express").Router();
const { auth } = require("../middleware/auth");
const { tenantModel } = require("../services/tenancy");
const { Lead, User, MonthlyTarget, ReviewSession, TrainingSession } = require("../models");
const S = require("../services/settings");
const ai = require("../services/ai");

// Tenant-isolated AI chat session history
const AiChatSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true, index: true },
    userId: { type: String, index: true },
    username: { type: String, default: "" },
    role: { type: String, default: "user" },
    title: { type: String, default: "New Conversation" },
    origin: { type: String, enum: ["chat", "statistics"], default: "chat" },
    messages: [
      {
        role: { type: String, enum: ["user", "assistant"] },
        content: { type: String },
        sources: { type: Array, default: [] },
        charts: { type: Array, default: [] },
        isReport: { type: Boolean, default: false },
        reportTitle: { type: String, default: null },
        reportMeta: { type: mongoose.Schema.Types.Mixed, default: null },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

const AiChatSession = tenantModel("AiChatSession", AiChatSessionSchema);

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const esc = (t) => String(t || "").replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
const fmtDate = (d) =>
  d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }) : null;
const fmtInr = (n, sym = "₹") => `${sym}${Math.round(Number(n || 0)).toLocaleString("en-IN")}`;

function getISTParts(d = new Date()) {
  const shifted = new Date(d.getTime() + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  };
}

function istBoundary(year, month, day, endOfDay = false) {
  return new Date(
    Date.UTC(year, month, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0) - IST_OFFSET_MS
  );
}

function getDateBounds(rangeStr = "this_month") {
  const now = new Date();
  const p = getISTParts(now);
  const todayStart = istBoundary(p.year, p.month, p.day, false);
  const todayEnd = istBoundary(p.year, p.month, p.day, true);
  const clean = String(rangeStr || "this_month").toLowerCase().replace(/[-_]/g, " ");

  if (clean.includes("today")) return { start: todayStart, end: todayEnd, label: `Today (${fmtDate(todayStart)})` };
  if (clean.includes("yesterday")) {
    const s = istBoundary(p.year, p.month, p.day - 1, false);
    const e = istBoundary(p.year, p.month, p.day - 1, true);
    return { start: s, end: e, label: `Yesterday (${fmtDate(s)})` };
  }
  if (clean.includes("this week")) {
    const off = p.weekday === 0 ? -6 : 1 - p.weekday;
    const s = istBoundary(p.year, p.month, p.day + off, false);
    return { start: s, end: todayEnd, label: `This Week (${fmtDate(s)} – ${fmtDate(todayEnd)})` };
  }
  if (clean.includes("last week")) {
    const off = p.weekday === 0 ? -6 : 1 - p.weekday;
    const s = istBoundary(p.year, p.month, p.day + off - 7, false);
    const e = istBoundary(p.year, p.month, p.day + off - 1, true);
    return { start: s, end: e, label: `Last Week (${fmtDate(s)} – ${fmtDate(e)})` };
  }
  if (clean.includes("last month")) {
    const s = istBoundary(p.year, p.month - 1, 1, false);
    const e = istBoundary(p.year, p.month, 0, true);
    return { start: s, end: e, label: `${fmtDate(s)} – ${fmtDate(e)}` };
  }
  if (clean.includes("all time")) {
    return { start: new Date(0), end: todayEnd, label: "All Time" };
  }
  const mStart = istBoundary(p.year, p.month, 1, false);
  return { start: mStart, end: todayEnd, label: `This Month (${fmtDate(mStart)} – ${fmtDate(todayEnd)})` };
}

function scopeMatch(match, user) {
  if (user?.role !== "admin" && user?.username) {
    match.assignedTo = user.username;
  }
  return match;
}

// ─── Tool Implementations against CustomCRM's Lead/Settings/Revenue Schema ──
async function toolQueryCrm(args, user, settings) {
  const { dateRange = "this_month", groupBy, source, product, temperature, stage, counsellor } = args || {};
  const bounds = getDateBounds(dateRange);
  const match = scopeMatch({ createdAt: { $gte: bounds.start, $lte: bounds.end } }, user);
  if (source) match.source = new RegExp(esc(source), "i");
  if (product) match.product = new RegExp(esc(product), "i");
  if (temperature) match.temperature = new RegExp(`^${esc(temperature)}$`, "i");
  if (stage) match.pipeline = new RegExp(esc(stage), "i");
  if (counsellor && user?.role === "admin") match.assignedTo = new RegExp(`^${esc(counsellor)}$`, "i");

  const wonKeys = S.stageKeysOfType(settings, "won");
  const lostKeys = S.stageKeysOfType(settings, "lost");
  const junkKeys = S.stageKeysOfType(settings, "junk");

  const [facet] = await Lead.aggregate([
    { $match: match },
    {
      $facet: {
        summary: [
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              won: { $sum: { $cond: [{ $in: ["$pipeline", wonKeys] }, 1, 0] } },
              lost: { $sum: { $cond: [{ $in: ["$pipeline", lostKeys] }, 1, 0] } },
              junk: { $sum: { $cond: [{ $in: ["$pipeline", junkKeys] }, 1, 0] } },
              noRemarks: { $sum: { $cond: [{ $eq: [{ $size: { $ifNull: ["$remarks", []] } }, 0] }, 1, 0] } },
              hot: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ["$temperature", ""] } }, "hot"] }, 1, 0] } },
              warm: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ["$temperature", ""] } }, "warm"] }, 1, 0] } },
              cold: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ["$temperature", ""] } }, "cold"] }, 1, 0] } },
            },
          },
        ],
        bySource: [
          { $group: { _id: { $ifNull: ["$source", "Unknown"] }, count: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", wonKeys] }, 1, 0] } } } },
          { $sort: { count: -1 } },
          { $limit: 12 },
        ],
        byCounsellor: [
          { $group: { _id: { $ifNull: ["$assignedTo", "Unassigned"] }, count: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", wonKeys] }, 1, 0] } } } },
          { $sort: { count: -1 } },
          { $limit: 12 },
        ],
        byStage: [
          { $group: { _id: { $ifNull: ["$pipeline", "new"] }, count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ],
        byProduct: [
          { $group: { _id: { $ifNull: ["$product", "Unspecified"] }, count: { $sum: 1 }, won: { $sum: { $cond: [{ $in: ["$pipeline", wonKeys] }, 1, 0] } } } },
          { $sort: { count: -1 } },
          { $limit: 10 },
        ],
      },
    },
  ]);

  const s = facet?.summary?.[0] || { total: 0, won: 0, lost: 0, junk: 0, noRemarks: 0, hot: 0, warm: 0, cold: 0 };
  const stageLabel = (k) => settings.stages.find((st) => st.key === k)?.label || k;

  return {
    period: bounds.label,
    totalLeads: s.total,
    wonCount: s.won,
    lostCount: s.lost,
    junkCount: s.junk,
    activeCount: Math.max(0, s.total - s.won - s.lost - s.junk),
    noRemarks: s.noRemarks,
    temperatures: { hot: s.hot, warm: s.warm, cold: s.cold },
    conversionRate: s.total > 0 ? `${((s.won / s.total) * 100).toFixed(1)}%` : "0%",
    groupBy: groupBy || null,
    bySource: (facet?.bySource || []).map((x) => ({ name: x._id || "Unknown", count: x.count, won: x.won })),
    byCounsellor: (facet?.byCounsellor || []).map((x) => ({
      name: x._id || "Unassigned",
      count: x.count,
      won: x.won,
      conversionRate: x.count > 0 ? `${((x.won / x.count) * 100).toFixed(1)}%` : "0%",
    })),
    byStage: (facet?.byStage || []).map((x) => ({ stage: stageLabel(x._id), count: x.count })),
    byProduct: (facet?.byProduct || []).map((x) => ({ name: x._id || "Unspecified", count: x.count, won: x.won })),
  };
}

async function toolReportRevenue(args, user, settings) {
  const { dateRange = "this_month", source, product, counsellor } = args || {};
  const bounds = getDateBounds(dateRange);
  const wonKeys = S.stageKeysOfType(settings, "won");
  const match = scopeMatch({ pipeline: { $in: wonKeys }, createdAt: { $gte: bounds.start, $lte: bounds.end } }, user);
  if (source) match.source = new RegExp(esc(source), "i");
  if (product) match.product = new RegExp(esc(product), "i");
  if (counsellor && user?.role === "admin") match.assignedTo = new RegExp(`^${esc(counsellor)}$`, "i");

  const now = new Date();
  const leads = await Lead.find(match).select("name phone product source assignedTo deal createdAt").lean();

  let totalBilled = 0;
  let totalPaid = 0;
  let overdueCount = 0;
  let overdueAmount = 0;
  const pendingLeads = [];
  const byProductMap = new Map();
  const byCounsellorMap = new Map();

  for (const l of leads) {
    const billed = Number(l.deal?.value || 0);
    const insts = Array.isArray(l.deal?.installments) ? l.deal.installments : [];
    const paid = insts.filter((i) => String(i.status || "").toLowerCase() === "paid").reduce((a, b) => a + Number(b.amount || 0), 0);
    const pending = Math.max(0, billed - paid);
    let leadOverdue = 0;
    for (const inst of insts) {
      if (String(inst.status || "").toLowerCase() !== "paid" && inst.dueDate && new Date(inst.dueDate) < now) {
        overdueCount++;
        overdueAmount += Number(inst.amount || 0);
        leadOverdue++;
      }
    }
    totalBilled += billed;
    totalPaid += paid;
    if (pending > 0) {
      pendingLeads.push({ name: l.name, phone: l.phone, product: l.product || "N/A", counsellor: l.assignedTo || "Unassigned", billed, paid, pending, overdue: leadOverdue });
    }
    const pKey = l.product || "Unspecified";
    const pCur = byProductMap.get(pKey) || { name: pKey, students: 0, billed: 0, paid: 0 };
    pCur.students++;
    pCur.billed += billed;
    pCur.paid += paid;
    byProductMap.set(pKey, pCur);

    const cKey = l.assignedTo || "Unassigned";
    const cCur = byCounsellorMap.get(cKey) || { name: cKey, students: 0, billed: 0, paid: 0 };
    cCur.students++;
    cCur.billed += billed;
    cCur.paid += paid;
    byCounsellorMap.set(cKey, cCur);
  }

  pendingLeads.sort((a, b) => b.pending - a.pending);

  return {
    period: bounds.label,
    enrolledStudents: leads.length,
    totalBilled,
    totalPaid,
    pendingBalance: Math.max(0, totalBilled - totalPaid),
    overdueInstallmentsCount: overdueCount,
    overdueAmount,
    byProduct: [...byProductMap.values()].sort((a, b) => b.billed - a.billed).slice(0, 10),
    byCounsellor: [...byCounsellorMap.values()].sort((a, b) => b.paid - a.paid).slice(0, 10),
    topPendingStudents: pendingLeads.slice(0, 12),
  };
}

async function toolGetLead(args, user, settings) {
  const q = String(args?.query || args?.leadName || "").trim();
  if (!q) return { found: false, message: "Provide a lead name, phone, or email." };
  const rx = new RegExp(esc(q), "i");
  const digits = q.replace(/\D/g, "");
  const match = scopeMatch(
    { $or: [{ name: rx }, { email: rx }, { product: rx }, ...(digits.length >= 5 ? [{ phone: new RegExp(digits.slice(-10)) }] : [{ phone: rx }])] },
    user
  );
  const leads = await Lead.find(match).sort({ updatedAt: -1 }).limit(5).lean();
  if (!leads.length) return { found: false, message: `No ${settings.labels.lead.toLowerCase()} found matching "${q}".` };

  const stageLabel = (k) => settings.stages.find((s) => s.key === k)?.label || k;
  return {
    found: true,
    count: leads.length,
    leads: leads.map((l) => ({
      leadId: l._id,
      name: l.name,
      phone: l.phone,
      email: l.email || null,
      source: l.source || "Unknown",
      product: l.product || "Unspecified",
      stage: stageLabel(l.pipeline),
      temperature: l.temperature || "Unclassified",
      counsellor: l.assignedTo || "Unassigned",
      reminder: l.reminder ? fmtDate(l.reminder) : null,
      dealValue: l.deal?.value || 0,
      remarks: (l.remarks || []).slice(-5).map((r) => ({ at: fmtDate(r.timestamp), by: r.by, remark: r.remark })),
      createdAt: fmtDate(l.createdAt),
    })),
  };
}

async function toolTargetsAndReviews(args, user) {
  const now = new Date();
  const p = getISTParts(now);
  const year = Number(args?.year) || p.year;
  const month = Number(args?.month) || p.month + 1;
  const tMatch = { year, month };
  if (user?.role !== "admin" && user?.username) tMatch.username = user.username;

  const [targets, reviews, trainings] = await Promise.all([
    MonthlyTarget.find(tMatch).lean().catch(() => []),
    ReviewSession.find(user?.role !== "admin" && user?.username ? { username: user.username } : {}).sort({ createdAt: -1 }).limit(10).lean().catch(() => []),
    TrainingSession.find(user?.role !== "admin" && user?.username ? { username: user.username } : {}).sort({ createdAt: -1 }).limit(10).lean().catch(() => []),
  ]);

  return {
    targetMonth: `${year}-${String(month).padStart(2, "0")}`,
    monthlyTargets: targets.map((t) => ({ counsellor: t.username, targetAmount: t.targetAmount || 0, targetWins: t.targetWins || 0 })),
    recentReviews: reviews.map((r) => ({ counsellor: r.username, date: r.date, status: r.status, rating: r.rating || null, summary: r.summary ? String(r.summary).slice(0, 200) : null })),
    recentTrainings: trainings.map((t) => ({ counsellor: t.username, topic: t.topic, status: t.status, score: t.score ?? null })),
  };
}

function buildCharts(toolName, res, sym = "₹") {
  if (!res || res.error) return [];
  const charts = [];
  const now = Date.now();
  if (toolName === "query_crm") {
    if (res.temperatures && (res.temperatures.hot || res.temperatures.warm || res.temperatures.cold)) {
      charts.push({
        id: `temp_${now}`,
        type: "donut",
        title: `Lead Temperature Split (${res.period})`,
        centerLabel: "Total",
        centerValue: String(res.totalLeads || 0),
        items: [
          { label: "Hot", value: res.temperatures.hot, displayValue: String(res.temperatures.hot) },
          { label: "Warm", value: res.temperatures.warm, displayValue: String(res.temperatures.warm) },
          { label: "Cold", value: res.temperatures.cold, displayValue: String(res.temperatures.cold) },
        ],
      });
    }
    if (res.bySource?.length > 1) {
      charts.push({
        id: `src_${now}`,
        type: "bar",
        title: `Leads by Source (${res.period})`,
        items: res.bySource.slice(0, 7).map((s) => ({
          label: s.name,
          value: s.count,
          displayValue: `${s.count} (${s.won} won)`,
        })),
      });
    }
    if (res.byStage?.length > 1) {
      charts.push({
        id: `stg_${now}`,
        type: "funnel",
        title: `Pipeline Stage Breakdown`,
        items: res.byStage.slice(0, 7).map((s) => ({ label: s.stage, value: s.count, displayValue: String(s.count) })),
      });
    }
  } else if (toolName === "report_revenue") {
    if (res.totalPaid > 0 || res.pendingBalance > 0) {
      charts.push({
        id: `rev_${now}`,
        type: "donut",
        title: `Fee Collection (${res.period})`,
        centerLabel: "Billed",
        centerValue: fmtInr(res.totalBilled, sym),
        items: [
          { label: "Paid", value: res.totalPaid, displayValue: fmtInr(res.totalPaid, sym) },
          { label: "Pending", value: res.pendingBalance, displayValue: fmtInr(res.pendingBalance, sym) },
        ],
      });
    }
    if (res.byProduct?.length > 0) {
      charts.push({
        id: `rev_prod_${now}`,
        type: "bar",
        title: "Revenue by Product / Course",
        items: res.byProduct.slice(0, 6).map((p) => ({
          label: p.name,
          value: p.paid,
          secondaryValue: p.billed,
          displayValue: fmtInr(p.paid, sym),
          secondaryLabel: `Billed ${fmtInr(p.billed, sym)}`,
        })),
      });
    }
  }
  return charts;
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "query_crm",
      description: "Query live CRM leads, conversion rates, pipeline stages, temperatures (Hot/Warm/Cold), sources, products, and counsellor breakdowns.",
      parameters: {
        type: "object",
        properties: {
          dateRange: { type: "string", description: "'today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', or 'all_time'" },
          source: { type: "string" },
          product: { type: "string" },
          temperature: { type: "string", enum: ["hot", "warm", "cold"] },
          stage: { type: "string" },
          counsellor: { type: "string" },
          groupBy: { type: "string", enum: ["source", "counsellor", "stage", "product"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "report_revenue",
      description: "Query revenue summary, total billed, collected payments, pending balances, overdue installments, and breakdowns by product or counsellor.",
      parameters: {
        type: "object",
        properties: {
          dateRange: { type: "string" },
          source: { type: "string" },
          product: { type: "string" },
          counsellor: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_lead",
      description: "Look up a specific lead or student by name, phone number, or email, including remarks, stage, temperature, and deal info.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "query_targets_and_reviews",
      description: "Query monthly targets, AI review meetings, and sales training sessions.",
      parameters: {
        type: "object",
        properties: { year: { type: "number" }, month: { type: "number" } },
      },
    },
  },
];

async function runTool(name, args, user, settings) {
  if (name === "query_crm") return toolQueryCrm(args, user, settings);
  if (name === "report_revenue") return toolReportRevenue(args, user, settings);
  if (name === "get_lead") return toolGetLead(args, user, settings);
  if (name === "query_targets_and_reviews") return toolTargetsAndReviews(args, user);
  return { error: `Unknown tool: ${name}` };
}

function buildSuggestions(settings) {
  const L = settings.labels;
  const topSource = settings.sources?.[0] || "Website";
  const secondSource = settings.sources?.[1] || "WhatsApp";
  const topProduct = settings.products?.[0] || L.product;

  return {
    questions: [
      `How many ${L.leads.toLowerCase()} came in so far today, broken down by source?`,
      `Which ${L.rep.toLowerCase()} has the highest conversion rate this month?`,
      "What is this month's revenue summary and pending balance?",
      `Which ${L.leads.toLowerCase()} are Hot or have no remarks yet?`,
      `Which ${L.purchased.toLowerCase()} records have overdue installments?`,
    ],
    statisticsQuestions: [
      `Compare conversion rates between ${topSource} and ${secondSource} this month`,
      `Show ${L.leads.toLowerCase()} breakdown by pipeline stage`,
      `Which ${L.product.toLowerCase()} has the highest ${L.purchased.toLowerCase()} count?`,
      "What is the fee collection split (paid vs pending vs overdue)?",
      `Compare ${L.rep.toLowerCase()} performance this month`,
    ],
    reportQuestions: [
      `/Report Overall CRM performance across ${L.leads}, ${L.purchased}, and revenue this month`,
      `/Report Compare all ${L.rep.toLowerCase()}s on leads, conversions, and collections`,
      "/Report Revenue collection, pending fees, and overdue installments",
      `/Report ${topSource} vs ${secondSource} lead volume and conversion analysis`,
      `/Report ${topProduct} demand and pipeline stage breakdown`,
    ],
  };
}

// ─── Express Routes ──────────────────────────────────────────────────────────
router.post("/ai/chat", auth, async (req, res) => {
  try {
    const { sessionId, message, origin } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ success: false, error: "Message is required." });
    }
    const text = String(message).trim();
    const settings = await S.getSettings();
    const currentSessionId = sessionId || `sess_${crypto.randomBytes(8).toString("hex")}`;
    const isReport = /^\/report\b/i.test(text);
    const reportQuestion = isReport ? text.replace(/^\/report\s*/i, "").trim() || "Overall CRM performance report" : text;

    const sessionDoc = await AiChatSession.findOneAndUpdate(
      { sessionId: currentSessionId },
      {
        $setOnInsert: {
          sessionId: currentSessionId,
          userId: req.user.id,
          username: req.user.username,
          role: req.user.role,
          title: text.slice(0, 40),
          origin: origin === "statistics" ? "statistics" : "chat",
        },
      },
      { upsert: true, new: true, projection: { messages: { $slice: -8 }, title: 1 } }
    ).lean();

    const L = settings.labels;
    const sym = settings.brand.currencySymbol || "₹";
    const sysPrompt = [
      `You are ${settings.brand.name} AI (Minmini AI), the intelligent CRM Assistant for ${settings.brand.name} (${settings.brand.industry}).`,
      `Workspace terminology: singular="${L.lead}", plural="${L.leads}", product="${L.product}", won="${L.purchased}", rep="${L.rep}", currency="${sym}".`,
      `Current user: ${req.user.username} (${req.user.role}).`,
      isReport
        ? "The user requested an executive /Report. Call the relevant CRM tools, then output a crisp Markdown report with: Executive Overview, 📅 **Data Period:**, Markdown breakdown tables, and 💡 **Suggestions:**."
        : "Always call the appropriate tool(s) first to retrieve live numbers before answering. Start with a 2-line direct answer with exact numbers, then 📅 **Data Period:**, then a clear Markdown table/breakdown, and end with 💡 **Suggestions:**.",
      "Never invent numbers or output MongoDB ObjectIds.",
    ].join("\n");

    const messages = [{ role: "system", content: sysPrompt }];
    for (const h of sessionDoc?.messages || []) {
      if (h.role === "user" || h.role === "assistant") messages.push({ role: h.role, content: h.content });
    }
    messages.push({ role: "user", content: isReport ? `Generate an all-round CRM report for: ${reportQuestion}` : text });

    let answer = "";
    const charts = [];
    const sources = [];
    let reportMeta = null;

    if (!ai.isConfigured()) {
      // Graceful deterministic fallback using live DB data even if OpenAI key is not set yet
      const [crmRes, revRes] = await Promise.all([
        toolQueryCrm({ dateRange: "this_month" }, req.user, settings),
        toolReportRevenue({ dateRange: "this_month" }, req.user, settings),
      ]);
      charts.push(...buildCharts("query_crm", crmRes, sym));
      answer = `**${crmRes.totalLeads} ${L.leads}** recorded this month (**${crmRes.wonCount} ${L.purchased}**, **${crmRes.conversionRate}** conversion) and **${fmtInr(revRes.totalPaid, sym)} collected** of **${fmtInr(revRes.totalBilled, sym)}** billed.\nAdd your OpenAI API key in **Settings → Connectors** to unlock full natural-language AI answers.\n\n📅 **Data Period:** ${crmRes.period}\n\n💡 **Suggestions:**\n- Configure **OPENAI_API_KEY** in **Connectors** for full conversational AI analysis.`;
    } else {
      const client = ai.getClient();
      const modelName = await ai.model();

      for (let round = 0; round < 3; round++) {
        const isLast = round === 2;
        const resp = await client.chat.completions.create({
          model: modelName,
          messages,
          ...(isLast ? {} : { tools: TOOLS, tool_choice: "auto" }),
          temperature: 0.2,
          max_tokens: isReport ? 2400 : 1200,
        });
        const choice = resp.choices?.[0];
        if (choice?.message?.tool_calls?.length && !isLast) {
          messages.push(choice.message);
          for (const tc of choice.message.tool_calls) {
            let args = {};
            try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}
            const toolRes = await runTool(tc.function.name, args, req.user, settings);
            charts.push(...buildCharts(tc.function.name, toolRes, sym));
            sources.push({ type: tc.function.name });
            if (isReport && tc.function.name === "query_crm") {
              reportMeta = {
                question: reportQuestion,
                period: toolRes.period,
                generatedAt: new Date().toISOString(),
                generatedBy: req.user.username,
                kpis: [
                  { label: L.leads, value: String(toolRes.totalLeads), sub: `${toolRes.activeCount} active`, tone: "blue" },
                  { label: L.purchased, value: String(toolRes.wonCount), sub: `${toolRes.conversionRate} rate`, tone: "green" },
                  { label: "Hot / Warm", value: `${toolRes.temperatures.hot} / ${toolRes.temperatures.warm}`, sub: `${toolRes.noRemarks} no remarks`, tone: "amber" },
                ],
              };
            }
            messages.push({ role: "tool", tool_call_id: tc.id, name: tc.function.name, content: JSON.stringify(toolRes) });
          }
          continue;
        }
        answer = (choice?.message?.content || "").trim();
        break;
      }
    }

    await AiChatSession.updateOne(
      { sessionId: currentSessionId },
      {
        $push: {
          messages: {
            $each: [
              { role: "user", content: text, createdAt: new Date() },
              {
                role: "assistant",
                content: answer,
                sources,
                charts: charts.slice(0, 4),
                isReport,
                reportTitle: isReport ? reportQuestion.slice(0, 80) : null,
                reportMeta,
                createdAt: new Date(),
              },
            ],
          },
        },
        ...(sessionDoc?.messages?.length ? {} : { $set: { title: text.slice(0, 40) } }),
      }
    );

    res.json({
      success: true,
      sessionId: currentSessionId,
      answer,
      sources,
      charts: charts.slice(0, 4),
      isReport,
      reportTitle: isReport ? reportQuestion.slice(0, 80) : null,
      reportMeta,
    });
  } catch (err) {
    console.error("Master AI chat error:", err);
    res.status(err.status || 500).json({ success: false, error: err.message || "Failed to process AI query." });
  }
});

router.get("/ai/suggested-questions", auth, async (_req, res) => {
  try {
    const settings = await S.getSettings();
    res.json(buildSuggestions(settings));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/ai/sessions", auth, async (req, res) => {
  try {
    const sessions = await AiChatSession.find({ userId: req.user.id })
      .select("sessionId title origin updatedAt createdAt")
      .sort({ updatedAt: -1 })
      .limit(20)
      .lean();
    res.json({ sessions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/ai/sessions/:sessionId", auth, async (req, res) => {
  try {
    const session = await AiChatSession.findOne({ sessionId: req.params.sessionId, userId: req.user.id }).lean();
    if (!session) return res.status(404).json({ error: "Session not found." });
    res.json({ session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/ai/sessions", auth, async (req, res) => {
  try {
    await AiChatSession.deleteMany({ userId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete("/ai/sessions/:sessionId", auth, async (req, res) => {
  try {
    await AiChatSession.deleteOne({ sessionId: req.params.sessionId, userId: req.user.id });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
