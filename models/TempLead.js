const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

// Contacts imported for a bulk WhatsApp campaign who are not leads yet. They are
// promoted to a Lead automatically when they reply on WhatsApp.
const tempLeadSchema = new mongoose.Schema({
  name: { type: String, default: "Unknown" },
  phone: { type: String, required: true, unique: true },
  campaignName: { type: String, required: true },
  message: { type: String, default: null },
  sentAt: { type: Date, default: Date.now },
  status: { type: String, enum: ["sent", "failed"], default: "sent" },
  source: { type: String, default: "bulk-import" },
  error: { type: String, default: "" },
}, { timestamps: true });
tempLeadSchema.index({ sentAt: -1 });

module.exports = { TempLead: tenantModel("TempLead", tempLeadSchema) };
