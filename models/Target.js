const mongoose = require("mongoose");

// Monthly goals per sales rep (Daily Report → targets).
const targetSchema = new mongoose.Schema({
  user: { type: String, required: true },
  month: { type: String, required: true },            // YYYY-MM
  leads: { type: Number, default: 0 },
  wins: { type: Number, default: 0 },
  revenue: { type: Number, default: 0 },
}, { timestamps: true });
targetSchema.index({ user: 1, month: 1 }, { unique: true });

module.exports = { Target: mongoose.models.Target || mongoose.model("Target", targetSchema) };
