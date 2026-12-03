const mongoose = require("mongoose");

const msgSchema = new mongoose.Schema({
  role: { type: String, enum: ["assistant", "user", "system"], required: true },
  content: { type: String, default: "" },
  at: { type: Date, default: Date.now },
}, { _id: false });

// AI manager check-in with one sales rep on one day.
const reviewSessionSchema = new mongoose.Schema({
  date: { type: String, required: true, index: true },          // YYYY-MM-DD (workspace timezone)
  rep: { type: String, required: true, index: true },           // username
  status: { type: String, enum: ["pending", "in_progress", "completed", "no_response"], default: "pending" },
  messages: { type: [msgSchema], default: [] },
  briefing: { type: String, default: "" },
  report: {
    verdict: { type: String, default: "" },
    summary: { type: String, default: "" },
    commitments: { type: [String], default: [] },
    risks: { type: [String], default: [] },
    coaching: { type: String, default: "" },
  },
  startedAt: { type: Date },
  completedAt: { type: Date },
}, { timestamps: true });
reviewSessionSchema.index({ date: 1, rep: 1 }, { unique: true });

// Sales-training session (one learner, one topic, one day).
const trainingSessionSchema = new mongoose.Schema({
  date: { type: String, required: true, index: true },
  rep: { type: String, required: true, index: true },
  topic: { type: String, required: true },
  status: { type: String, enum: ["in_progress", "completed"], default: "in_progress" },
  messages: { type: [msgSchema], default: [] },
  questionsAsked: { type: Number, default: 0 },
  score: { type: Number, default: null },
  maxScore: { type: Number, default: null },
  startedAt: { type: Date, default: Date.now },
  completedAt: { type: Date },
}, { timestamps: true });

// Cached AI output (mentor insights etc.)
const aiCacheSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed },
  expiresAt: { type: Date },
}, { timestamps: true });

// Assistant chat history (AI Mentor "ask", Statistics Q&A)
const assistantChatSchema = new mongoose.Schema({
  user: { type: String, required: true, index: true },
  scope: { type: String, default: "mentor" },
  title: { type: String, default: "" },
  messages: { type: [msgSchema], default: [] },
}, { timestamps: true });

module.exports = {
  ReviewSession: mongoose.models.ReviewSession || mongoose.model("ReviewSession", reviewSessionSchema),
  TrainingSession: mongoose.models.TrainingSession || mongoose.model("TrainingSession", trainingSessionSchema),
  AiCache: mongoose.models.AiCache || mongoose.model("AiCache", aiCacheSchema),
  AssistantChat: mongoose.models.AssistantChat || mongoose.model("AssistantChat", assistantChatSchema),
};
