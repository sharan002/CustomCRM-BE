const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

// Single-document workspace configuration (key = "workspace").
const settingsSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed, default: {} },
  updatedBy: { type: String, default: "" },
}, { timestamps: true });

module.exports = { Settings: tenantModel("Settings", settingsSchema) };
