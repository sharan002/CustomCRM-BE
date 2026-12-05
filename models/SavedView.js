const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");

// A saved lead filter ("Custom view" in Zoho terms).
//   filters: the same object the Leads screen sends to POST /leads/query
//   shared:  visible to everyone (admins only can share)
const savedViewSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  owner: { type: String, required: true, index: true },
  shared: { type: Boolean, default: false },
  filters: { type: mongoose.Schema.Types.Mixed, default: {} },
  sort: { type: mongoose.Schema.Types.Mixed, default: null },
  columns: { type: [String], default: [] },
}, { timestamps: true });

module.exports = { SavedView: tenantModel("SavedView", savedViewSchema) };
