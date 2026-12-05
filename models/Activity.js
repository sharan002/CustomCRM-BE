const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

// Immutable audit/activity trail. Powers the Daily Report, Statistics, the AI
// review briefing and the lead timeline.
const activitySchema = new mongoose.Schema({
  lead: { type: mongoose.Schema.Types.ObjectId, ref: "Lead", index: true },
  leadName: { type: String, default: "" },
  leadPhone: { type: String, default: "" },
  user: { type: String, default: "system", index: true },         // username who did it
  type: {
    type: String,
    enum: ["lead_created", "remark", "stage_change", "assign", "temperature", "reminder", "message", "revenue", "field_update", "import"],
    required: true,
  },
  from: { type: String, default: "" },
  to: { type: String, default: "" },
  note: { type: String, default: "" },
  at: { type: Date, default: Date.now, index: true },
}, { versionKey: false });

activitySchema.index({ user: 1, at: -1 });
activitySchema.index({ type: 1, at: -1 });

module.exports = { Activity: tenantModel("Activity", activitySchema) };
