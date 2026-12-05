const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

// One record of a custom module (a patient, a property, a site visit…). The module's fields are defined in
// settings.modules; `data` holds the values, keyed by field key. Stored in the workspace's own database.
const moduleRecordSchema = new mongoose.Schema({
  module: { type: String, required: true },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  title: { type: String, default: "" },        // value of the module's title field (list + search)
  searchText: { type: String, default: "" },   // lower-cased text of every value (simple search)
  createdBy: { type: String, default: "" },
  updatedBy: { type: String, default: "" },
}, { timestamps: true, minimize: false });
moduleRecordSchema.index({ module: 1, createdAt: -1 });
moduleRecordSchema.index({ module: 1, title: 1 });

// Data saved by AI Studio pages (routes/extensions.js): small JSON documents in named collections, per workspace.
const extensionDocSchema = new mongoose.Schema({
  collectionName: { type: String, required: true },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  createdBy: { type: String, default: "" },
  updatedBy: { type: String, default: "" },
}, { timestamps: true, minimize: false });
extensionDocSchema.index({ collectionName: 1, createdAt: -1 });

module.exports = {
  ModuleRecord: tenantModel("ModuleRecord", moduleRecordSchema),
  ExtensionDoc: tenantModel("ExtensionDoc", extensionDocSchema),
};
