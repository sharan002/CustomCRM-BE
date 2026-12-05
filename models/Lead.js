const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

const remarkSchema = new mongoose.Schema({
  remark: { type: String, required: true },
  by: { type: String, default: "" },
  timestamp: { type: Date, default: Date.now },
}, { _id: true });

const conversationSchema = new mongoose.Schema({
  userMsg: { type: String, default: "" },
  botReply: { type: String, default: "" },
  direction: { type: String, enum: ["in", "out"], default: "in" },
  timestamp: { type: Date, default: Date.now },
}, { _id: false });

const installmentSchema = new mongoose.Schema({
  number: Number,
  dueDate: Date,
  amount: Number,
  status: { type: String, enum: ["Pending", "Paid"], default: "Pending" },
  paidAt: { type: Date, default: null },
  method: { type: String, default: "" },
  reference: { type: String, default: "" },
}, { _id: true });

// A lead is the single core record. Anything industry-specific lives in
// `customFields` (definitions are configured in Settings → Custom fields).
const leadSchema = new mongoose.Schema({
  name: { type: String, trim: true, default: "Unknown" },
  phone: { type: String, required: true, unique: true, trim: true },
  email: { type: String, trim: true, lowercase: true, default: "" },
  company: { type: String, trim: true, default: "" },
  designation: { type: String, trim: true, default: "" },
  city: { type: String, trim: true, default: "" },
  location: { type: String, trim: true, default: "" },

  source: { type: String, trim: true, default: "" },           // where the lead came from
  product: { type: String, trim: true, default: "" },          // service / product of interest
  campaign: { type: String, trim: true, default: "" },
  tags: { type: [String], default: [] },
  customFields: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },

  assignedTo: { type: String, default: "", index: true },       // User.username
  pipeline: { type: String, default: "new" },                    // stage key from Settings
  temperature: { type: String, default: "" },                    // hot / warm / cold (configurable)
  pipelineChangedAt: { type: Date, default: Date.now },
  lostReason: { type: String, default: "" },
  wonAt: { type: Date, default: null },

  remarks: [remarkSchema],
  reminder: { type: Date, default: null },
  reminderNote: { type: String, default: "" },
  conversations: [conversationSchema],

  // Revenue (the "Purchased" / "Revenue" screens)
  deal: {
    value: { type: Number, default: 0 },
    currency: { type: String, default: "" },
    installments: { type: [installmentSchema], default: [] },
    billedAt: { type: Date, default: null },
    notes: { type: String, default: "" },
  },

  // Meta attribution (Lead Ads + Click-to-WhatsApp)
  leadgenId: { type: String, default: null, index: { sparse: true } },
  ctwa: {
    adId: { type: String, default: null },
    adsetId: { type: String, default: null },
    campaignId: { type: String, default: null },
    ctwaClid: { type: String, default: null },
    headline: { type: String, default: null },
    sourceUrl: { type: String, default: null },
    clickedAt: { type: Date, default: null },
  },
  metaEvents: [{
    eventName: String,
    stage: String,
    sentAt: { type: Date, default: Date.now },
    success: { type: Boolean, default: false },
    message: { type: String, default: null },
  }],

  // AI
  score: { type: Number, default: null },
  aiSummary: { type: String, default: "" },
  aiSummaryAt: { type: Date, default: null },

  lastInteracted: { type: Date, default: Date.now },
  lastActivityAt: { type: Date, default: Date.now },
  createdBy: { type: String, default: "" },
}, { timestamps: { createdAt: "createdAt", updatedAt: "updatedAt" } });

leadSchema.index({ pipeline: 1 });
leadSchema.index({ createdAt: -1 });
leadSchema.index({ assignedTo: 1, createdAt: -1 });
leadSchema.index({ assignedTo: 1, pipeline: 1 });
leadSchema.index({ assignedTo: 1, reminder: 1 });
leadSchema.index({ source: 1 });
leadSchema.index({ product: 1 });
leadSchema.index({ temperature: 1 });
leadSchema.index({ tags: 1 });
leadSchema.index({ "ctwa.adId": 1 }, { sparse: true });
leadSchema.index({ name: "text", phone: "text", email: "text", company: "text" });

module.exports = { Lead: tenantModel("Lead", leadSchema) };
