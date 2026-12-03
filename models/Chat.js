const mongoose = require("mongoose");

// Team group chat + lead groups (broadcast lists)
const groupMessageSchema = new mongoose.Schema({
  sender: { type: String, required: true },
  message: { type: String, required: true },
  timestamp: { type: Date, default: Date.now, index: true },
}, { versionKey: false });

const leadGroupSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, default: "" },
  createdBy: { type: String, default: "" },
  members: [{ type: mongoose.Schema.Types.ObjectId, ref: "Lead" }],
}, { timestamps: true });

module.exports = {
  GroupMessage: mongoose.models.GroupMessage || mongoose.model("GroupMessage", groupMessageSchema),
  LeadGroup: mongoose.models.LeadGroup || mongoose.model("LeadGroup", leadGroupSchema),
};
