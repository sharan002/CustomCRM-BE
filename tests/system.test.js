const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const express = require("express");
const jwt = require("jsonwebtoken");

const env = require("../config/env");
if (!env.jwtSecret || env.jwtSecret.length < 16) {
  env.jwtSecret = "system-test-jwt-secret-1234567890";
}

const models = require("../models");
const tenancy = require("../services/tenancy");
const ai = require("../services/ai");
const settingsSvc = require("../services/settings");
const realtime = require("../services/realtime");

describe("End-to-end CRM system lifecycle", () => {
  let app;
  const adminId = "507f1f77bcf86cd799439011";
  const repId = "507f1f77bcf86cd799439012";
  const leadId = "507f1f77bcf86cd799439031";
  const testTenant = { id: "legacy", legacy: true, status: "active" };

  const store = {
    leads: new Map(),
    activities: [],
  };

  const mockSettings = {
    brand: { name: "BotKovai", industry: "EdTech", currency: "INR", currencySymbol: "₹" },
    labels: { lead: "Student enquiry", leads: "Student enquiries", product: "Course", purchased: "Enrolled", rep: "Counsellor" },
    stages: [
      { key: "new", label: "New", type: "open", notify: false },
      { key: "demo-booked", label: "Demo Booked", type: "open", notify: false },
      { key: "enrolled", label: "Enrolled", type: "won", notify: false },
      { key: "not-interested", label: "Not Interested", type: "lost", notify: false },
    ],
    temperatures: [
      { key: "hot", label: "Hot", color: "#ef4444" },
      { key: "warm", label: "Warm", color: "#f59e0b" },
      { key: "cold", label: "Cold", color: "#3b82f6" },
    ],
    customFields: [],
    ai: { autoScore: true, prompts: {} },
    assignment: { autoAssign: false, excludedUsers: [] },
    notifications: {},
  };

  const orig = {};
  let aiReply = "Warm";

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
    await tenancy.runAs(testTenant, async () => {
      orig.userFindById = models.User.findById;
      models.User.findById = (id) => ({
        lean: async () => {
          if (String(id) === adminId) return { _id: adminId, username: "admin", role: "admin", active: true };
          if (String(id) === repId) return { _id: repId, username: "sanjay", role: "user", active: true };
          return null;
        },
      });

      orig.leadFindOne = models.Lead.findOne;
      models.Lead.findOne = async (q) => {
        for (const l of store.leads.values()) {
          if (q?.phone && l.phone === q.phone) return l;
        }
        return null;
      };

      orig.leadCreate = models.Lead.create;
      models.Lead.create = async (doc) => {
        const saved = {
          _id: leadId,
          ...doc,
          remarks: [],
          save: async function () { store.leads.set(String(this._id), this); return this; },
        };
        store.leads.set(leadId, saved);
        return saved;
      };

      orig.leadFindById = models.Lead.findById;
      models.Lead.findById = async (id) => store.leads.get(String(id)) || null;

      orig.leadFindByIdAndDelete = models.Lead.findByIdAndDelete;
      models.Lead.findByIdAndDelete = async (id) => {
        const existing = store.leads.get(String(id)) || null;
        if (existing) store.leads.delete(String(id));
        return existing;
      };

      orig.groupUpdateMany = models.LeadGroup.updateMany;
      models.LeadGroup.updateMany = async () => ({ modifiedCount: 0 });

      orig.activityCreate = models.Activity.create;
      models.Activity.create = async (doc) => {
        const entry = { _id: String(store.activities.length + 1), at: new Date(), ...doc };
        store.activities.push(entry);
        return entry;
      };

      orig.activityFind = models.Activity.find;
      models.Activity.find = (q) => ({
        sort: () => ({
          limit: () => ({
            lean: async () => store.activities.filter((a) => String(a.lead) === String(q.lead)).reverse(),
          }),
        }),
      });
    });

    orig.getSettings = settingsSvc.getSettings;
    orig.getPrompt = settingsSvc.getPrompt;
    settingsSvc.getSettings = async () => mockSettings;
    settingsSvc.getPrompt = async () => "Classify Hot, Warm, or Cold.";

    orig.aiIsConfigured = ai.isConfigured;
    orig.aiChat = ai.chat;
    ai.isConfigured = () => true;
    ai.chat = async () => aiReply;

    orig.toAdmins = realtime.toAdmins;
    orig.toUser = realtime.toUser;
    realtime.toAdmins = () => {};
    realtime.toUser = () => {};

    app = express();
    app.use(express.json());
    app.use((_req, _res, next) => tenancy.runAs(testTenant, next));
    app.use(require("../routes/leads"));
    app.use((_req, res) => res.status(404).json({ success: false, message: "Not found" }));
  });

  after(async () => {
    await tenancy.runAs(testTenant, async () => {
      models.User.findById = orig.userFindById;
      models.Lead.findOne = orig.leadFindOne;
      models.Lead.create = orig.leadCreate;
      models.Lead.findById = orig.leadFindById;
      models.Lead.findByIdAndDelete = orig.leadFindByIdAndDelete;
      models.LeadGroup.updateMany = orig.groupUpdateMany;
      models.Activity.create = orig.activityCreate;
      models.Activity.find = orig.activityFind;
    });
    settingsSvc.getSettings = orig.getSettings;
    settingsSvc.getPrompt = orig.getPrompt;
    ai.isConfigured = orig.aiIsConfigured;
    ai.chat = orig.aiChat;
    realtime.toAdmins = orig.toAdmins;
    realtime.toUser = orig.toUser;
  });

  it("runs complete lead lifecycle: create -> AI classify remarks -> stage change -> timeline -> RBAC delete", async () => {
    const adminToken = makeToken({ _id: adminId, username: "admin", role: "admin" });
    const repToken = makeToken({ _id: repId, username: "sanjay", role: "user" });

    // 1. Create lead with initial remark (AI classifies Warm)
    aiReply = "Warm";
    const created = await req("POST", "/leads", {
      token: adminToken,
      body: { name: "Karthik", phone: "9876543210", product: "Gen AI", assignedTo: "sanjay", remark: "Evaluating syllabus" },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.lead.temperature, "warm");

    // 2. Rep logs strong buying-intent remark (AI re-classifies Hot)
    aiReply = "Hot";
    const remarked = await req("POST", `/leads/${leadId}/remarks`, {
      token: repToken,
      body: { remark: "Asked for fee structure and tomorrow's demo link" },
    });
    assert.equal(remarked.status, 200);
    assert.equal(remarked.data.lead.temperature, "hot");

    // 3. Rep moves stage to Demo Booked
    const staged = await req("PUT", `/leads/${leadId}/stage`, {
      token: repToken,
      body: { pipeline: "demo-booked" },
    });
    assert.equal(staged.status, 200);
    assert.equal(staged.data.lead.pipeline, "demo-booked");

    // 4. Timeline records lead creation, remarks, AI temperature transitions, and stage change
    const timeline = await req("GET", `/leads/${leadId}/timeline`, { token: repToken });
    assert.equal(timeline.status, 200);
    const types = timeline.data.timeline.map((t) => t.type);
    assert.ok(types.includes("lead_created"));
    assert.ok(types.includes("remark"));
    assert.ok(types.includes("temperature"));
    assert.ok(types.includes("stage_change"));

    // 5. Rep cannot delete lead (403); Admin can delete lead (200)
    const repDel = await req("DELETE", `/leads/${leadId}`, { token: repToken });
    assert.equal(repDel.status, 403);

    const adminDel = await req("DELETE", `/leads/${leadId}`, { token: adminToken });
    assert.equal(adminDel.status, 200);
    assert.equal(adminDel.data.success, true);
  });
});
