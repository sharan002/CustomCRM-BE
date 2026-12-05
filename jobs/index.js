// Background jobs. Everything is timezone-aware (TIMEZONE env) and safe to run on a single instance.
const tenv = require("../config/tenantEnv"); // per-workspace connector values (SaaS)
const cron = require("node-cron");
const { Lead, ReviewSession, User } = require("../models");
const S = require("../services/settings");
const realtime = require("../services/realtime");
const { nudge } = require("../services/staffNotify");
const { dateString, hhmm, weekday, addDays } = require("../services/time");
const env = require("../config/env");
const tenancy = require("../services/tenancy");

// SaaS: every job runs once per workspace, inside that workspace's context (its database, connectors, socket rooms).
const fired = new Set(); // "workspace:kind:YYYY-MM-DD" so a schedule runs once per day per workspace
const once = (key) => {
  key = `${tenancy.currentTenant()?.id || "_"}:${key}`;
  if (fired.has(key)) return false;
  fired.add(key);
  if (fired.size > 5000) fired.delete(fired.values().next().value);
  return true;
};

function start() {
  // 1) Every minute: scheduled AI features
  cron.schedule("* * * * *", () => tenancy.forEachTenant(async () => {
    try {
      const s = await S.getSettings();
      const now = hhmm(), day = weekday(), today = dateString();

      const rm = s.ai.reviewMeeting;
      if (rm?.enabled && rm.time === now && (rm.days || []).includes(day) && once(`review:${today}`)) {
        const { createReviewSession } = require("../routes/ai");
        const reps = await User.find({ role: "user", active: { $ne: false }, reviewEnabled: { $ne: false } }).select("username").lean();
        for (const r of reps) {
          await createReviewSession(r.username, today, { openNow: env.hasOpenAI }).catch((e) => console.error("review prepare failed:", r.username, e.message));
          nudge(r.username, { event: "review_ready", title: "Review meeting", message: "Your daily review meeting is ready — open Review Meeting in the CRM." }).catch(() => {});
        }
        console.log(`🗓  Prepared review meetings for ${reps.length} rep(s)`);
      }

      const st = s.ai.salesTraining;
      if (st?.enabled && st.time === now && (st.days || []).includes(day) && once(`training:${today}`)) {
        const reps = await User.find({ role: "user", active: { $ne: false }, trainingEnabled: { $ne: false } }).select("username").lean();
        for (const r of reps) nudge(r.username, { event: "training_ready", title: "Sales training", message: "Today's sales training is ready — open Sales Training in the CRM." }).catch(() => {});
        console.log(`🎓 Notified ${reps.length} rep(s) about sales training`);
      }
    } catch (e) { console.error("schedule tick failed:", e.message); }
  }, { label: "schedule tick" }), { timezone: env.timezone });

  // 2) Every 5 minutes: follow-up reminders that just came due → in-app alert for the rep
  let lastCheck = new Date();
  cron.schedule("*/5 * * * *", () => {
    const from = lastCheck, to = new Date(); lastCheck = to;
    return tenancy.forEachTenant(async () => {
    try {
      const s = await S.getSettings();
      const due = await Lead.find({ reminder: { $gt: from, $lte: to }, pipeline: { $in: S.stageKeysOfType(s, "open") } }).select("name phone assignedTo reminderNote").limit(500).lean();
      for (const l of due) realtime.toUser(l.assignedTo, "reminder_due", { id: l._id, name: l.name, phone: l.phone, note: l.reminderNote || "" });
    } catch (e) { console.error("reminder tick failed:", e.message); }
    }, { label: "reminder tick" });
  });

  // 3) Nightly: review meetings that nobody opened are closed as "no response"
  // hourly, because each workspace's midnight is at a different time (safe to repeat)
  cron.schedule("10 * * * *", () => tenancy.forEachTenant(async () => {
    try {
      const r = await ReviewSession.updateMany({ date: { $lt: dateString() }, status: { $in: ["pending", "in_progress"] }, "messages.1": { $exists: false } }, { $set: { status: "no_response", completedAt: new Date() } });
      if (r.modifiedCount) console.log(`🌙 Closed ${r.modifiedCount} unanswered review meeting(s)`);
    } catch (e) { console.error("nightly review close failed:", e.message); }
  }, { label: "nightly review close" }), { timezone: env.timezone });

  // 4) Safety net: pull WhatsApp template status from Meta every 30 min
  cron.schedule("*/30 * * * *", () => tenancy.forEachTenant(async () => {
    if (!tenv.WABA_ID || !tenv.WHATSAPP_TOKEN) return;
    try { await require("../connectors/whatsapp/sync").syncTemplatesFromMeta("default"); }
    catch (e) { console.error("template sync failed:", e.message); }
  }, { feature: "whatsapp", label: "template sync" }));
}

module.exports = { start };
