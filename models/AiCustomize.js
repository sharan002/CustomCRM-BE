const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

// A configuration change suggested by the AI assistant (or the onboarding questions). Nothing is applied until an admin
// presses Apply. Stored in the workspace's own database, like every other CRM model.
const aiProposalSchema = new mongoose.Schema({
  user: { type: String, required: true, index: true },        // username of the admin who asked
  source: { type: String, enum: ["assistant", "onboarding"], default: "assistant" },
  request: { type: String, default: "" },                     // what the admin asked for
  explanation: { type: String, default: "" },                 // the AI's description of the change
  patch: { type: mongoose.Schema.Types.Mixed, required: true }, // sanitized settings patch
  changes: { type: [mongoose.Schema.Types.Mixed], default: [] }, // readable diff (services/aiCustomize.describeChanges)
  removals: { type: Boolean, default: false },                 // removes stages / fields / list items → needs an extra confirmation
  baseHash: { type: String, default: "" },                     // settings fingerprint when proposed (stale-proposal check)
  status: { type: String, enum: ["pending", "applied", "discarded"], default: "pending", index: true },
  appliedAt: { type: Date },
  versionId: { type: mongoose.Schema.Types.ObjectId },
}, { timestamps: true });

// The settings as they were before an AI change was applied — powers "Undo".
const configVersionSchema = new mongoose.Schema({
  by: { type: String, default: "" },
  reason: { type: String, default: "" },                       // "onboarding", "assistant", …
  proposalId: { type: mongoose.Schema.Types.ObjectId, default: null },
  before: { type: mongoose.Schema.Types.Mixed, required: true }, // only the parts of the settings the change touched
  after: { type: mongoose.Schema.Types.Mixed, required: true },
  changes: { type: [mongoose.Schema.Types.Mixed], default: [] },
  undoneAt: { type: Date, default: null },
  undoneBy: { type: String, default: "" },
}, { timestamps: true });
configVersionSchema.index({ createdAt: -1 });

module.exports = {
  AiProposal: tenantModel("AiProposal", aiProposalSchema),
  ConfigVersion: tenantModel("ConfigVersion", configVersionSchema),
};
