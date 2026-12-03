const mongoose = require("mongoose");

// Single-document workspace configuration (key = "workspace").
const settingsSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed, default: {} },
  updatedBy: { type: String, default: "" },
}, { timestamps: true });

module.exports = { Settings: mongoose.models.Settings || mongoose.model("Settings", settingsSchema) };
