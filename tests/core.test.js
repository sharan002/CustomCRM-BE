const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { normalizePhone, isValidPhone } = require("../services/phone");
const { findStage, findTemperature, stageKeysOfType, slug } = require("../services/settings");
const { buildLeadQuery } = require("../services/leadQuery");
const defaults = require("../config/defaults");
const { buildStagesFromLabels } = require("../services/provision");

const sampleSettings = {
  stages: [
    { key: "new", label: "New", type: "open" },
    { key: "contacted", label: "Contacted", type: "open" },
    { key: "enrolled", label: "Enrolled", type: "won" },
    { key: "not-interested", label: "Not Interested", type: "lost" },
    { key: "irrelevant", label: "Irrelevant", type: "junk" },
  ],
  temperatures: [
    { key: "hot", label: "Hot", color: "#ef4444" },
    { key: "warm", label: "Warm", color: "#f59e0b" },
    { key: "cold", label: "Cold", color: "#3b82f6" },
  ],
  customFields: [],
};

describe("phone normalization", () => {
  it("normalizes 10-digit Indian numbers with default country code", () => {
    assert.equal(normalizePhone("98765 43210", "91"), "919876543210");
    assert.equal(normalizePhone("09876543210", "91"), "919876543210");
    assert.equal(normalizePhone("+1 (415) 555-0100", "91"), "14155550100");
    assert.equal(normalizePhone("", "91"), "");
  });

  it("validates normalized phone numbers", () => {
    assert.equal(isValidPhone("919876543210"), true);
    assert.equal(isValidPhone("12345"), false);
    assert.equal(isValidPhone(""), false);
  });
});

describe("settings helpers", () => {
  it("resolves stages by key or label case-insensitively", () => {
    assert.equal(findStage(sampleSettings, "new")?.key, "new");
    assert.equal(findStage(sampleSettings, "Enrolled")?.key, "enrolled");
    assert.equal(findStage(sampleSettings, "missing"), null);
  });

  it("resolves temperatures by key or label", () => {
    assert.equal(findTemperature(sampleSettings, "Hot"), "hot");
    assert.equal(findTemperature(sampleSettings, "WARM"), "warm");
    assert.equal(findTemperature(sampleSettings, "cold"), "cold");
    assert.equal(findTemperature(sampleSettings, "unknown"), "");
  });

  it("extracts stage keys by type and creates clean slugs", () => {
    assert.deepEqual(stageKeysOfType(sampleSettings, "open"), ["new", "contacted"]);
    assert.deepEqual(stageKeysOfType(sampleSettings, "won"), ["enrolled"]);
    assert.equal(slug("Not Interested!"), "not-interested");
  });
});

describe("leadQuery builder", () => {
  it("scopes non-admin users to their own assigned leads", async () => {
    const q = await buildLeadQuery({
      filters: {},
      user: { role: "user", username: "sanjay" },
      settings: sampleSettings,
    });
    assert.ok(JSON.stringify(q).includes('"sanjay"'));
  });

  it("builds temperature and noRemarks filters", async () => {
    const q = await buildLeadQuery({
      filters: { temperatures: ["hot"], noRemarks: true },
      user: { role: "admin", username: "admin" },
      settings: sampleSettings,
    });
    assert.ok(Array.isArray(q.$and));
    assert.equal(q.$and.length, 2);
  });
});

describe("AI lead scoring defaults", () => {
  it("includes Hot, Warm, Cold classification prompt", () => {
    const text = defaults.DEFAULT_PROMPTS.leadScoring;
    assert.match(text, /Hot/);
    assert.match(text, /Warm/);
    assert.match(text, /Cold/);
  });
});

describe("AI website provisioning helpers", () => {
  it("builds typed CRM pipeline stages from AI-analyzed website labels", () => {
    const stages = buildStagesFromLabels(["New", "Consultation Booked", "Treatment Completed", "Not Interested", "Irrelevant"]);
    assert.equal(stages.length, 5);
    assert.equal(stages[0].type, "open");
    assert.equal(stages[1].type, "won");
    assert.equal(stages[2].type, "won");
    assert.equal(stages[3].type, "lost");
    assert.equal(stages[4].type, "junk");
  });
});
