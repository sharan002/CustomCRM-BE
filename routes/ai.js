// AI features: Review Meeting, Sales Training, AI Mentor.
// Every system prompt is read from Settings (admin-editable in each screen) — nothing is hard-coded here
// except small technical suffixes that keep the response format machine-readable.
const router = require("express").Router();
const mongoose = require("mongoose");
const { Lead, User, Activity, ReviewSession, TrainingSession, AiCache, AssistantChat, Target } = require("../models");
const { auth, requireAdmin } = require("../middleware/auth");
const S = require("../services/settings");
const ai = require("../services/ai");
const { nudge } = require("../services/staffNotify");
const { dateString, dayBounds, addDays } = require("../services/time");

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  if (!(e.status && e.status < 500)) console.error(e);
  res.status(e.status || 500).json({ success: false, message: e.message || "Server error" });
});
const isAdmin = (req) => req.user.role === "admin";
const clip = (s, n) => String(s || "").slice(0, n);

// ═══════════════════════════════ REVIEW MEETING ═══════════════════════════════
async function buildBriefing(username, date) {
  const s = await S.getSettings();
  const open = S.stageKeysOfType(s, "open"), won = S.stageKeysOfType(s, "won");
  const { start, end } = dayBounds(date);
  const own = { assignedTo: username };
  const fmt = (l) => `${l.name} (${l.phone}) — ${S.findStage(s, l.pipeline)?.label || l.pipeline}${l.product ? `, ${l.product}` : ""}`;
  const [openN, overdue, noRemarks, stale, touched, wonM, assignedToday] = await Promise.all([
    Lead.countDocuments({ ...own, pipeline: { $in: open } }),
    Lead.find({ ...own, pipeline: { $in: open }, reminder: { $lt: end, $ne: null } }).sort({ reminder: 1 }).limit(8).select("name phone pipeline product reminder").lean(),
    Lead.find({ ...own, pipeline: { $in: open }, remarks: { $size: 0 } }).sort({ createdAt: 1 }).limit(8).select("name phone pipeline product createdAt").lean(),
    Lead.find({ ...own, pipeline: { $in: open }, lastActivityAt: { $lt: new Date(end.getTime() - 5 * 86400000) } }).sort({ lastActivityAt: 1 }).limit(6).select("name phone pipeline product lastActivityAt").lean(),
    Activity.aggregate([{ $match: { user: username, type: "remark", at: { $gte: start, $lte: end } } }, { $group: { _id: "$lead" } }, { $count: "n" }]),
    Lead.countDocuments({ ...own, pipeline: { $in: won }, wonAt: { $gte: dayBounds(date.slice(0, 8) + "01").start, $lte: end } }),
    Lead.countDocuments({ ...own, createdAt: { $gte: start, $lte: end } }),
  ]);
  const target = await Target.findOne({ user: username, month: date.slice(0, 7) }).lean();
  const prev = await ReviewSession.findOne({ rep: username, date: { $lt: date }, status: "completed" }).sort({ date: -1 }).lean();
  const lines = [
    `Open leads: ${openN}. New leads assigned today: ${assignedToday}. Leads with a remark logged today: ${touched[0]?.n || 0}. Wins this month: ${wonM}${target?.wins ? ` of target ${target.wins}` : ""}.`,
    overdue.length ? `Overdue follow-ups:\n${overdue.map((l) => `- ${fmt(l)} (due ${dateString(l.reminder)})`).join("\n")}` : "No overdue follow-ups.",
    noRemarks.length ? `Leads with NO remark yet:\n${noRemarks.map((l) => `- ${fmt(l)} (created ${dateString(l.createdAt)})`).join("\n")}` : "Every open lead has at least one remark.",
    stale.length ? `Stale leads (no activity 5+ days):\n${stale.map((l) => `- ${fmt(l)} (last activity ${dateString(l.lastActivityAt)})`).join("\n")}` : "",
  ].filter(Boolean);
  const history = prev ? `Last review (${prev.date}) — verdict ${prev.report?.verdict || "n/a"}. Commitments: ${(prev.report?.commitments || []).join("; ") || "none recorded"}.` : "No previous review on record.";
  return { briefing: lines.join("\n\n"), history };
}

const END_TOKEN = "[[END]]";
const REVIEW_SUFFIX = `\n\n(Technical rule: keep every message under 90 words. When the review is complete and you have given your closing summary of tomorrow's commitments, end that final message with the exact token ${END_TOKEN}.)`;

async function reviewSystem(session, rep) {
  const date = session.date;
  return (await S.getPrompt("reviewMeeting", { rep, date, briefing: session.briefing, history: (await buildBriefing(rep, date)).history })) + REVIEW_SUFFIX;
}

async function createReviewSession(rep, date, { openNow = false } = {}) {
  let session = await ReviewSession.findOne({ date, rep });
  if (!session) {
    const { briefing } = await buildBriefing(rep, date);
    session = await ReviewSession.create({ date, rep, briefing, status: "pending" });
  }
  if (openNow && !session.messages.length && !["completed", "no_response"].includes(session.status)) await openReview(session);
  return session;
}

async function openReview(session) {
  if (session.messages.length) return session;
  const sys = await reviewSystem(session, session.rep);
  const first = await ai.chat([{ role: "system", content: sys }, { role: "user", content: "Start the review now with your opening message." }], { maxTokens: 250 });
  session.messages.push({ role: "assistant", content: first.replace(END_TOKEN, "").trim() });
  session.status = "in_progress"; session.startedAt = new Date();
  await session.save();
  return session;
}

async function finishReview(session, status = "completed") {
  if (session.status === "completed") return session;
  const s = await S.getSettings();
  const convo = session.messages.map((m) => `${m.role === "assistant" ? "MANAGER" : session.rep.toUpperCase()}: ${m.content}`).join("\n");
  if (session.messages.some((m) => m.role === "user")) {
    const r = await ai.chatJson([
      { role: "system", content: await S.getPrompt("reviewSummary", { rep: session.rep, date: session.date }) },
      { role: "user", content: `CRM BRIEFING:\n${session.briefing}\n\nCONVERSATION:\n${convo}`.slice(0, 14000) },
    ], { maxTokens: 700 });
    session.report = {
      verdict: ["GOOD", "AVERAGE", "NEEDS_IMPROVEMENT"].includes(r.verdict) ? r.verdict : "AVERAGE",
      summary: clip(r.summary, 2000), commitments: (r.commitments || []).map(String).slice(0, 10), risks: (r.risks || []).map(String).slice(0, 10), coaching: clip(r.coaching, 1500),
    };
    session.status = status;
  } else session.status = "no_response";
  session.completedAt = new Date();
  await session.save();
  return session;
}

const canSee = (req, session) => isAdmin(req) || session.rep === req.user.username;

router.get("/review/config", auth, wrap(async (req, res) => {
  const s = await S.getSettings();
  res.json({ success: true, config: s.ai.reviewMeeting, aiConfigured: ai.isConfigured() });
}));

router.get("/review/dates", auth, requireAdmin, wrap(async (req, res) => {
  const rows = await ReviewSession.aggregate([{ $group: { _id: "$date", total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } }, needsImprovement: { $sum: { $cond: [{ $eq: ["$report.verdict", "NEEDS_IMPROVEMENT"] }, 1, 0] } } } }, { $sort: { _id: -1 } }, { $limit: 90 }]);
  res.json({ success: true, dates: rows.map((r) => ({ date: r._id, total: r.total, completed: r.completed, needsImprovement: r.needsImprovement })) });
}));

router.get("/review/sessions", auth, wrap(async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : dateString();
  const q = { date, ...(isAdmin(req) ? {} : { rep: req.user.username }) };
  res.json({ success: true, date, sessions: await ReviewSession.find(q).sort({ rep: 1 }).select("-briefing").lean() });
}));

router.get("/review/sessions/:id", auth, wrap(async (req, res) => {
  const session = mongoose.isValidObjectId(req.params.id) && await ReviewSession.findById(req.params.id).lean();
  if (!session) return res.status(404).json({ success: false, message: "Not found" });
  if (!canSee(req, session)) return res.status(403).json({ success: false, message: "Not allowed" });
  res.json({ success: true, session });
}));

// Admin: prepare today's reviews for all (or one) reps and notify them. Rep: open my own review now.
router.post("/review/start", auth, wrap(async (req, res) => {
  const date = dateString();
  if (!isAdmin(req)) {
    const s = await createReviewSession(req.user.username, date, { openNow: true });
    return res.json({ success: true, session: s });
  }
  const names = req.body.rep ? [req.body.rep] : (await User.find({ role: "user", active: { $ne: false }, reviewEnabled: { $ne: false } }).select("username").lean()).map((u) => u.username);
  let created = 0;
  for (const rep of names) {
    const s = await createReviewSession(rep, date, { openNow: ai.isConfigured() });
    created++;
    nudge(rep, { event: "review_ready", title: "Review meeting", message: "Your daily review meeting is ready — open Review Meeting in the CRM." }).catch(() => {});
  }
  res.json({ success: true, prepared: created, date });
}));

router.post("/review/sessions/:id/reply", auth, wrap(async (req, res) => {
  const session = mongoose.isValidObjectId(req.params.id) && await ReviewSession.findById(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: "Not found" });
  if (session.rep !== req.user.username) return res.status(403).json({ success: false, message: "Only the rep being reviewed can reply" });
  if (session.status === "completed" || session.status === "no_response") return res.status(400).json({ success: false, message: "This review is closed" });
  const text = clip(req.body.content, 2000).trim();
  if (!text) return res.status(400).json({ success: false, message: "Type a reply" });
  await openReview(session);
  session.messages.push({ role: "user", content: text });
  const s = await S.getSettings();
  const userTurns = session.messages.filter((m) => m.role === "user").length;
  const maxTurns = Number(s.ai.reviewMeeting?.maxTurns) || 8;
  const sys = (await reviewSystem(session, session.rep)) + (userTurns >= maxTurns ? "\n\nThis is the final turn: close the review now and end with the token." : "");
  const raw = await ai.chat([{ role: "system", content: sys }, ...session.messages.map((m) => ({ role: m.role, content: m.content }))], { maxTokens: 300 });
  const done = raw.includes(END_TOKEN) || userTurns >= maxTurns;
  session.messages.push({ role: "assistant", content: raw.replace(END_TOKEN, "").trim() });
  await session.save();
  if (done) await finishReview(session);
  res.json({ success: true, session: await ReviewSession.findById(session._id).lean(), done });
}));

router.post("/review/sessions/:id/finish", auth, wrap(async (req, res) => {
  const session = mongoose.isValidObjectId(req.params.id) && await ReviewSession.findById(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: "Not found" });
  if (!canSee(req, session)) return res.status(403).json({ success: false, message: "Not allowed" });
  await finishReview(session);
  res.json({ success: true, session: await ReviewSession.findById(session._id).lean() });
}));

router.delete("/review/sessions/:id", auth, requireAdmin, wrap(async (req, res) => {
  await ReviewSession.findByIdAndDelete(req.params.id);
  res.json({ success: true });
}));

router.put("/review/config", auth, requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const cfg = { enabled: !!b.enabled, time: /^\d{2}:\d{2}$/.test(b.time || "") ? b.time : "17:00", days: (b.days || []).map(Number).filter((d) => d >= 0 && d <= 6), maxTurns: Math.min(Math.max(Number(b.maxTurns) || 8, 2), 20) };
  await S.saveSettings({ ai: { reviewMeeting: cfg } }, req.user.username);
  res.json({ success: true, config: cfg });
}));

// ═══════════════════════════════ SALES TRAINING ═══════════════════════════════
const TRAIN_SUFFIX = `\n\n(Technical rule: reply ONLY with JSON {"message": "<text to show the learner>", "score": <0-10 grade of the learner's LATEST answer, or null if they have not answered a question yet>, "done": <true only after the final question has been graded and you have given the final summary>}.)`;

async function trainingSystem(session, s) {
  return (await S.getPrompt("salesTraining", { rep: session.rep, topic: session.topic, questionCount: s.ai.salesTraining.questionCount || 5 })) + TRAIN_SUFFIX;
}

async function pickTopic(s) {
  const topics = (s.ai.salesTraining.topics || []).filter(Boolean);
  const recent = await TrainingSession.find().sort({ createdAt: -1 }).limit(30).select("topic").lean();
  const recentTopics = [...new Set(recent.map((r) => r.topic))];
  if (topics.length) return topics.find((t) => !recentTopics.slice(0, topics.length - 1).includes(t)) || topics[0];
  const t = await ai.chat([{ role: "user", content: await S.getPrompt("salesTrainingTopics", { recentTopics: recentTopics.slice(0, 10).join(", ") || "none" }) }], { maxTokens: 30, temperature: 0.8 });
  return t.replace(/["\n]/g, "").trim().slice(0, 80) || "Handling price objections";
}

router.get("/training/config", auth, wrap(async (req, res) => {
  const s = await S.getSettings();
  res.json({ success: true, config: s.ai.salesTraining, aiConfigured: ai.isConfigured() });
}));

router.put("/training/config", auth, requireAdmin, wrap(async (req, res) => {
  const b = req.body || {};
  const cfg = {
    enabled: !!b.enabled, time: /^\d{2}:\d{2}$/.test(b.time || "") ? b.time : "15:30",
    days: (b.days || []).map(Number).filter((d) => d >= 0 && d <= 6),
    topics: [...new Set((b.topics || []).map((t) => String(t).trim()).filter(Boolean))].slice(0, 100),
    questionCount: Math.min(Math.max(Number(b.questionCount) || 5, 1), 15),
  };
  await S.saveSettings({ ai: { salesTraining: cfg } }, req.user.username);
  res.json({ success: true, config: cfg });
}));

router.get("/training/dates", auth, wrap(async (req, res) => {
  const match = isAdmin(req) ? {} : { rep: req.user.username };
  const rows = await TrainingSession.aggregate([{ $match: match }, { $group: { _id: "$date", total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } }, avg: { $avg: { $cond: [{ $gt: ["$maxScore", 0] }, { $multiply: [{ $divide: ["$score", "$maxScore"] }, 100] }, null] } } } }, { $sort: { _id: -1 } }, { $limit: 90 }]);
  res.json({ success: true, dates: rows.map((r) => ({ date: r._id, total: r.total, completed: r.completed, avgPercent: r.avg === null ? null : Math.round(r.avg) })) });
}));

router.get("/training/sessions", auth, wrap(async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "") ? req.query.date : dateString();
  const q = { date, ...(isAdmin(req) ? {} : { rep: req.user.username }) };
  res.json({ success: true, date, sessions: await TrainingSession.find(q).sort({ rep: 1 }).select("-messages").lean() });
}));

router.get("/training/sessions/:id", auth, wrap(async (req, res) => {
  const t = mongoose.isValidObjectId(req.params.id) && await TrainingSession.findById(req.params.id).lean();
  if (!t) return res.status(404).json({ success: false, message: "Not found" });
  if (!isAdmin(req) && t.rep !== req.user.username) return res.status(403).json({ success: false, message: "Not allowed" });
  res.json({ success: true, session: t });
}));

router.get("/training/history", auth, wrap(async (req, res) => {
  const rep = isAdmin(req) && req.query.rep ? String(req.query.rep) : req.user.username;
  const sessions = await TrainingSession.find({ rep }).sort({ createdAt: -1 }).limit(60).select("-messages").lean();
  let leaderboard = [];
  if (isAdmin(req)) {
    leaderboard = (await TrainingSession.aggregate([{ $match: { status: "completed", maxScore: { $gt: 0 } } }, { $group: { _id: "$rep", sessions: { $sum: 1 }, score: { $sum: "$score" }, max: { $sum: "$maxScore" } } }, { $sort: { sessions: -1 } }]))
      .map((r) => ({ rep: r._id, sessions: r.sessions, percent: Math.round((r.score / r.max) * 100) }));
  }
  res.json({ success: true, rep, sessions, leaderboard });
}));

router.post("/training/start", auth, wrap(async (req, res) => {
  const s = await S.getSettings();
  const rep = req.user.username;
  const date = dateString();
  const open = await TrainingSession.findOne({ rep, date, status: "in_progress" });
  if (open) return res.json({ success: true, session: open });
  const topic = clip(req.body.topic, 120).trim() || (await pickTopic(s));
  const qCount = s.ai.salesTraining.questionCount || 5;
  const session = new TrainingSession({ date, rep, topic, maxScore: qCount * 10 });
  const raw = await ai.chatJson([{ role: "system", content: await trainingSystem(session, s) }, { role: "user", content: "Begin the session: give the short lesson and ask the first question." }], { maxTokens: 500 });
  session.messages.push({ role: "assistant", content: raw.message || "Let's begin." });
  session.questionsAsked = 1;
  await session.save();
  res.json({ success: true, session });
}));

router.post("/training/sessions/:id/reply", auth, wrap(async (req, res) => {
  const session = mongoose.isValidObjectId(req.params.id) && await TrainingSession.findById(req.params.id);
  if (!session) return res.status(404).json({ success: false, message: "Not found" });
  if (session.rep !== req.user.username) return res.status(403).json({ success: false, message: "Not your session" });
  if (session.status === "completed") return res.status(400).json({ success: false, message: "Session already completed" });
  const text = clip(req.body.content, 2000).trim();
  if (!text) return res.status(400).json({ success: false, message: "Type your answer" });
  const s = await S.getSettings();
  session.messages.push({ role: "user", content: text });
  const raw = await ai.chatJson([{ role: "system", content: await trainingSystem(session, s) }, ...session.messages.map((m) => ({ role: m.role, content: m.content }))], { maxTokens: 600 });
  const qCount = s.ai.salesTraining.questionCount || 5;
  const score = typeof raw.score === "number" ? Math.min(Math.max(raw.score, 0), 10) : null;
  if (score !== null) session.score = (session.score || 0) + score;
  const answered = session.messages.filter((m) => m.role === "user").length;
  const done = raw.done === true || answered >= qCount; // the last answer is always the end of the session
  session.messages.push({ role: "assistant", content: raw.message || "Thanks." });
  if (!done && answered < qCount) session.questionsAsked = Math.min(qCount, answered + 1);
  if (done) { session.status = "completed"; session.completedAt = new Date(); session.maxScore = qCount * 10; }
  await session.save();
  res.json({ success: true, session, done: session.status === "completed" });
}));

router.post("/training/trigger", auth, requireAdmin, wrap(async (req, res) => {
  const reps = await User.find({ role: "user", active: { $ne: false }, trainingEnabled: { $ne: false } }).select("username").lean();
  for (const r of reps) nudge(r.username, { event: "training_ready", title: "Sales training", message: "Today's sales training is ready — open Sales Training in the CRM." }).catch(() => {});
  res.json({ success: true, notified: reps.length });
}));

router.post("/training/assistant/ask", auth, wrap(async (req, res) => {
  const question = clip(req.body.question, 1500).trim();
  if (!question) return res.status(400).json({ success: false, message: "Ask a question" });
  const covered = await TrainingSession.distinct("topic");
  const history = Array.isArray(req.body.history) ? req.body.history.slice(-8).filter((m) => ["user", "assistant"].includes(m?.role)).map((m) => ({ role: m.role, content: clip(m.content, 1500) })) : [];
  const answer = await ai.chat([{ role: "system", content: await S.getPrompt("salesTrainingAssistant", { topicsCovered: covered.slice(0, 40).join(", ") || "none yet" }) }, ...history, { role: "user", content: question }], { maxTokens: 600 });
  res.json({ success: true, answer });
}));

// ═══════════════════════════════ AI MENTOR ═══════════════════════════════
const decode = (s = "") => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();

async function fetchNews(query) {
  try {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query + " when:7d")}&hl=en&gl=US&ceid=US:en`;
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; GenericCRM/1.0)" } });
    if (!r.ok) return [];
    const xml = await r.text();
    const items = [];
    const rx = /<item>([\s\S]*?)<\/item>/g; let m;
    while ((m = rx.exec(xml)) && items.length < 20) {
      const b = m[1];
      const pick = (t) => decode((b.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1] || "");
      const title = pick("title"), link = pick("link");
      if (title && link) items.push({ title, link, source: pick("source") || "News", pubDate: pick("pubDate") });
    }
    return items;
  } catch { return []; }
}

router.get("/ai/mentor/categories", auth, wrap(async (req, res) => {
  const s = await S.getSettings();
  res.json({ success: true, categories: (s.ai.mentor?.categories || []).map(({ id, label, query }) => ({ id, label, query })) });
}));

router.put("/ai/mentor/categories", auth, requireAdmin, wrap(async (req, res) => {
  const cats = (req.body.categories || []).map((c, i) => ({ id: S.slug(c.id || c.label) || `c${i}`, label: clip(c.label, 40).trim(), query: clip(c.query, 200).trim() })).filter((c) => c.label && c.query).slice(0, 10);
  if (!cats.length) return res.status(400).json({ success: false, message: "Add at least one category" });
  await S.saveSettings({ ai: { mentor: { categories: cats } } }, req.user.username);
  res.json({ success: true, categories: cats });
}));

router.get("/ai/mentor/insights", auth, wrap(async (req, res) => {
  const s = await S.getSettings();
  const cats = s.ai.mentor?.categories || [];
  const cat = cats.find((c) => c.id === req.query.category) || cats[0];
  if (!cat) return res.json({ success: true, insights: [] });
  const key = `mentor:${cat.id}:${cat.query}`;
  const cached = await AiCache.findOne({ key }).lean();
  if (cached && !req.query.refresh && cached.expiresAt > new Date()) return res.json({ success: true, insights: cached.value, updatedAt: cached.updatedAt, cached: true });
  const query = S.interpolate(cat.query, { industry: s.brand.industry, company: s.brand.name });
  const items = await fetchNews(query);
  await AiCache.findOneAndUpdate({ key }, { value: items, expiresAt: new Date(Date.now() + 3 * 3600 * 1000) }, { upsert: true });
  res.json({ success: true, insights: items, updatedAt: new Date() });
}));

router.post("/ai/mentor/plan", auth, wrap(async (req, res) => {
  const { title, link, source } = req.body || {};
  if (!title) return res.status(400).json({ success: false, message: "title required" });
  const s = await S.getSettings();
  const out = await ai.chat([
    { role: "system", content: await S.getPrompt("aiMentor", { category: "news item" }) },
    { role: "user", content: `News item: "${clip(title, 300)}" (${clip(source, 80)}) ${clip(link, 300)}\n\nExplain in plain language what this means for ${s.brand.name} and give a concrete 3-step action plan for this week. If you cannot verify details beyond the headline, say so.` },
  ], { maxTokens: 600 });
  res.json({ success: true, plan: out });
}));

router.post("/ai/mentor/ask", auth, wrap(async (req, res) => {
  const question = clip(req.body.question, 2000).trim();
  if (!question) return res.status(400).json({ success: false, message: "Ask a question" });
  const history = Array.isArray(req.body.history) ? req.body.history.slice(-10).filter((m) => ["user", "assistant"].includes(m?.role)).map((m) => ({ role: m.role, content: clip(m.content, 2000) })) : [];
  const answer = await ai.chat([{ role: "system", content: await S.getPrompt("aiMentor", { category: "general business guidance" }) }, ...history, { role: "user", content: question }], { maxTokens: 700 });
  res.json({ success: true, answer });
}));

module.exports = router;
module.exports.createReviewSession = createReviewSession;
module.exports.finishReview = finishReview;
