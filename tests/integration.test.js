const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const express = require("express");
const jwt = require("jsonwebtoken");

const env = require("../config/env");
if (!env.jwtSecret || env.jwtSecret.length < 16) {
  env.jwtSecret = "integration-test-jwt-secret-123456";
}

const models = require("../models");
const tenancy = require("../services/tenancy");
const ai = require("../services/ai");
const aiStrategist = require("../services/aiStrategist");
const settingsSvc = require("../services/settings");

describe("HTTP API integration tests", () => {
  let app;
  const adminId = "507f1f77bcf86cd799439011";
  const repId = "507f1f77bcf86cd799439012";
  const leadId = "507f1f77bcf86cd799439021";

  const mockSettings = {
    brand: { name: "BotKovai", industry: "EdTech", currency: "INR", currencySymbol: "₹" },
    labels: { lead: "Student enquiry", leads: "Student enquiries", product: "Course", purchased: "Enrolled", rep: "Counsellor" },
    stages: [
      { key: "new", label: "New", type: "open" },
      { key: "enrolled", label: "Enrolled", type: "won" },
    ],
    temperatures: [
      { key: "hot", label: "Hot", color: "#ef4444" },
      { key: "warm", label: "Warm", color: "#f59e0b" },
      { key: "cold", label: "Cold", color: "#3b82f6" },
    ],
    customFields: [],
    ai: { autoScore: true, prompts: {} },
    assignment: { autoAssign: true, excludedUsers: [] },
  };

  let leadDoc;
  const orig = {};
  const testTenant = { id: "legacy", legacy: true, status: "active" };

  function makeToken(user) {
    return jwt.sign({ id: user._id, username: user.username, role: user.role, tid: "legacy" }, env.jwtSecret, { expiresIn: "1h" });
  }

  async function req(method, path, { token, body } = {}) {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const reqStream = Readable.from(payload ? [payload] : []);
    reqStream.url = path;
    reqStream.method = method;
    reqStream.headers = {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(payload ? { "content-length": String(payload.length) } : {}),
    };
    reqStream.socket = { remoteAddress: "127.0.0.1" };
    reqStream.connection = reqStream.socket;

    return new Promise((resolve, reject) => {
      const chunks = [];
      const headers = {};
      const resObj = {
        statusCode: 200,
        headersSent: false,
        locals: {},
        status(code) { this.statusCode = code; return this; },
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
        getHeader(k) { return headers[k.toLowerCase()]; },
        removeHeader(k) { delete headers[k.toLowerCase()]; },
        set(k, v) { this.setHeader(k, v); return this; },
        header(k, v) { return this.set(k, v); },
        type(t) { this.setHeader("content-type", t); return this; },
        json(obj) {
          this.setHeader("content-type", "application/json");
          this.end(JSON.stringify(obj));
          return this;
        },
        send(val) {
          this.end(typeof val === "string" || Buffer.isBuffer(val) ? val : JSON.stringify(val));
          return this;
        },
        write(c) { if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
        end(c) {
          if (c) this.write(c);
          this.headersSent = true;
          const raw = Buffer.concat(chunks).toString("utf8");
          let data = {};
          try { data = JSON.parse(raw); } catch {}
          resolve({ status: this.statusCode, data });
        },
      };
      app(reqStream, resObj, (err) => (err ? reject(err) : resObj.status(404).json({ success: false, message: "Not found" })));
    });
  }

  before(async () => {
    leadDoc = {
      _id: leadId,
      name: "Aarav",
      phone: "919876543210",
      product: "Gen AI",
      pipeline: "new",
      temperature: "",
      assignedTo: "sanjay",
      reminder: new Date(Date.now() - 60_000),
      remarks: [],
      tags: [],
      customFields: {},
      save: async function () { return this; },
    };

    await tenancy.runAs(testTenant, async () => {
      orig.userFindById = models.User.findById;
      models.User.findById = (id) => ({
        lean: async () => {
          if (String(id) === adminId) return { _id: adminId, username: "admin", role: "admin", active: true };
          if (String(id) === repId) return { _id: repId, username: "sanjay", role: "user", active: true };
          return null;
        },
      });

      orig.leadFindById = models.Lead.findById;
      models.Lead.findById = async (id) => (String(id) === leadId ? leadDoc : null);

      orig.activityCreate = models.Activity.create;
      models.Activity.create = async (doc) => doc;
    });

    orig.getSettings = settingsSvc.getSettings;
    orig.getPrompt = settingsSvc.getPrompt;
    settingsSvc.getSettings = async () => mockSettings;
    settingsSvc.getPrompt = async () => "Classify Hot, Warm, or Cold.";

    orig.aiIsConfigured = ai.isConfigured;
    orig.aiChat = ai.chat;
    ai.isConfigured = () => true;
    ai.chat = async () => "Hot";

    orig.askStrategist = aiStrategist.askStrategist;
    aiStrategist.askStrategist = async (q) => `Mocked strategy answer for: ${q}`;

    app = express();
    app.use(express.json());
    app.use((_req, _res, next) => tenancy.runAs(testTenant, next));
    app.get("/health", (_req, res) => res.json({ ok: true, setup: "ready" }));
    app.use(require("../routes/leads"));
    app.use(require("../routes/aiStrategist"));
    app.use((_req, res) => res.status(404).json({ success: false, message: "Not found" }));
  });

  after(async () => {
    await tenancy.runAs(testTenant, async () => {
      models.User.findById = orig.userFindById;
      models.Lead.findById = orig.leadFindById;
      models.Activity.create = orig.activityCreate;
    });
    settingsSvc.getSettings = orig.getSettings;
    settingsSvc.getPrompt = orig.getPrompt;
    ai.isConfigured = orig.aiIsConfigured;
    ai.chat = orig.aiChat;
    aiStrategist.askStrategist = orig.askStrategist;
  });

  it("GET /health returns ok and unknown route returns 404", async () => {
    const h = await req("GET", "/health");
    assert.equal(h.status, 200);
    assert.equal(h.data.ok, true);

    const nf = await req("GET", "/does-not-exist");
    assert.equal(nf.status, 404);
    assert.equal(nf.data.success, false);
  });

  it("enforces JWT auth (401) and admin role (403)", async () => {
    const noAuth = await req("POST", "/leads/query", { body: {} });
    assert.equal(noAuth.status, 401);

    const badAuth = await req("POST", "/leads/query", { token: "invalid.jwt.token", body: {} });
    assert.equal(badAuth.status, 401);

    const repToken = makeToken({ _id: repId, username: "sanjay", role: "user" });
    const forbidden = await req("GET", "/strategist/overview", { token: repToken });
    assert.equal(forbidden.status, 403);
  });

  it("POST /leads/:id/remarks validates input, clears past reminder, and runs AI classification", async () => {
    const repToken = makeToken({ _id: repId, username: "sanjay", role: "user" });

    const empty = await req("POST", `/leads/${leadId}/remarks`, { token: repToken, body: { remark: "   " } });
    assert.equal(empty.status, 400);

    const ok = await req("POST", `/leads/${leadId}/remarks`, {
      token: repToken,
      body: { remark: "Asked about Gen AI fees and batch joining dates" },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.success, true);
    assert.equal(ok.data.lead.remarks.length, 1);
    assert.equal(ok.data.lead.reminder, null);
    assert.equal(ok.data.lead.temperature, "hot");
  });

  it("PUT /leads/:id ignores manual temperature overrides", async () => {
    const adminToken = makeToken({ _id: adminId, username: "admin", role: "admin" });
    const res = await req("PUT", `/leads/${leadId}`, {
      token: adminToken,
      body: { name: "Aarav Updated", temperature: "cold" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.lead.name, "Aarav Updated");
    assert.equal(res.data.lead.temperature, "hot");
  });

  it("POST /strategist/ask and POST /leads/bulk validate request payloads", async () => {
    const adminToken = makeToken({ _id: adminId, username: "admin", role: "admin" });

    const badStrategist = await req("POST", "/strategist/ask", { token: adminToken, body: {} });
    assert.equal(badStrategist.status, 400);

    const badBulk = await req("POST", "/leads/bulk", { token: adminToken, body: { ids: [], action: "stage", value: "enrolled" } });
    assert.equal(badBulk.status, 400);
  });
});
