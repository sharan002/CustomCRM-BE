const { Settings } = require("../models");
const { buildDefaultSettings, DEFAULT_PROMPTS, PROMPT_DEFS } = require("../config/defaults");
const env = require("../config/env");

const tenancy = require("./tenancy");

const KEY = "workspace";
// Cached per workspace (SaaS): key = tenant id.
const caches = new Map();
const TTL = 15 * 1000;
const cacheKey = () => tenancy.currentTenant()?.id || "_";

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
function deepMerge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = isObj(base[k]) && isObj(over[k]) ? deepMerge(base[k], over[k]) : over[k];
  return out;
}

async function getSettings({ fresh = false } = {}) {
  const k = cacheKey();
  const c = caches.get(k);
  if (!fresh && c && Date.now() - c.at < TTL) return c.value;
  const doc = await Settings.findOne({ key: KEY }).lean();
  const value = deepMerge(buildDefaultSettings(), doc?.value || {});
  // arrays are replaced wholesale (deepMerge handles that), but guarantee non-empty stages
  if (!Array.isArray(value.stages) || !value.stages.length) value.stages = buildDefaultSettings().stages;
  caches.set(k, { value, at: Date.now() });
  return value;
}

async function saveSettings(patch, username = "") {
  const current = await getSettings({ fresh: true });
  const next = deepMerge(current, patch);
  // Only persist what differs from defaults is overkill — store the full doc.
  await Settings.findOneAndUpdate({ key: KEY }, { $set: { value: next, updatedBy: username } }, { upsert: true });
  caches.delete(cacheKey());
  // SaaS: keep the workspace's name in the admin panel in step with its brand name
  const t = tenancy.currentTenant();
  if (patch?.brand?.name && t && tenancy.isReady() && patch.brand.name !== t.name) {
    require("../models/platform").Tenant().updateOne({ _id: t.id }, { $set: { name: String(patch.brand.name).slice(0, 80) } })
      .then(() => tenancy.forget(t.id)).catch(() => {});
  }
  return getSettings({ fresh: true });
}

function interpolate(text, vars = {}) {
  return String(text || "").replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k) => (vars[k] === undefined || vars[k] === null ? "" : String(vars[k])));
}

// Returns the admin-edited prompt (or the default) with {{variables}} filled in.
async function getPrompt(name, vars = {}) {
  const s = await getSettings();
  const custom = s.ai?.prompts?.[name];
  const text = typeof custom === "string" && custom.trim() ? custom : DEFAULT_PROMPTS[name] || "";
  return interpolate(text, { company: s.brand.name, industry: s.brand.industry, ...vars });
}

async function promptCatalog() {
  const s = await getSettings();
  return Object.entries(PROMPT_DEFS).map(([key, def]) => {
    const custom = s.ai?.prompts?.[key];
    const isCustom = typeof custom === "string" && custom.trim() && custom !== def.text;
    return { key, title: def.title, description: def.description, variables: def.variables, text: isCustom ? custom : def.text, defaultText: def.text, isCustom: !!isCustom };
  });
}

// ── Pipeline helpers ────────────────────────────────────────────────────────
const slug = (s) => String(s || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function findStage(settings, keyOrLabel) {
  if (!keyOrLabel) return null;
  const k = String(keyOrLabel).toLowerCase().trim();
  return settings.stages.find((s) => s.key === k || s.label.toLowerCase() === k || s.key === slug(k)) || null;
}
const firstOpenStage = (settings) => (settings.stages.find((s) => s.type === "open") || settings.stages[0]).key;
const stageKeysOfType = (settings, type) => settings.stages.filter((s) => s.type === type).map((s) => s.key);

function findTemperature(settings, v) {
  if (!v) return "";
  const k = String(v).toLowerCase().trim();
  const t = settings.temperatures.find((t) => t.key === k || t.label.toLowerCase() === k);
  return t ? t.key : "";
}

// Validate + normalise an incoming settings patch (admin input).
function sanitizePatch(p = {}) {
  const out = {};
  if (isObj(p.brand)) {
    out.brand = {};
    for (const k of ["name", "tagline", "industry", "logoUrl", "primaryColor", "currency", "currencySymbol"]) if (typeof p.brand[k] === "string") out.brand[k] = p.brand[k].trim();
  }
  if (isObj(p.labels)) {
    out.labels = {};
    for (const k of ["lead", "leads", "product", "purchased", "rep"]) if (typeof p.labels[k] === "string" && p.labels[k].trim()) out.labels[k] = p.labels[k].trim();
  }
  if (Array.isArray(p.stages)) {
    const seen = new Set();
    const stages = [];
    for (const s of p.stages) {
      const label = String(s.label || "").trim();
      if (!label) continue;
      let key = slug(s.key || label) || `stage-${stages.length + 1}`;
      while (seen.has(key)) key += "-2";
      seen.add(key);
      stages.push({
        key, label,
        color: /^#[0-9a-f]{3,8}$/i.test(s.color || "") ? s.color : "#64748b",
        type: ["open", "won", "lost", "junk"].includes(s.type) ? s.type : "open",
        metaEvent: String(s.metaEvent || "").trim(),
        notify: !!s.notify,
      });
    }
    if (!stages.some((s) => s.type === "open")) throw new Error("Pipeline needs at least one 'open' stage");
    out.stages = stages;
  }
  if (Array.isArray(p.temperatures)) {
    out.temperatures = p.temperatures.filter((t) => t && String(t.label || "").trim()).map((t) => ({
      key: slug(t.key || t.label), label: String(t.label).trim(), color: /^#[0-9a-f]{3,8}$/i.test(t.color || "") ? t.color : "#64748b",
    }));
  }
  for (const k of ["sources", "products", "lostReasons"]) {
    if (Array.isArray(p[k])) out[k] = [...new Set(p[k].map((x) => String(x || "").trim()).filter(Boolean))];
  }
  if (Array.isArray(p.customFields)) {
    const seen = new Set();
    out.customFields = [];
    for (const f of p.customFields) {
      const label = String(f.label || "").trim();
      if (!label) continue;
      let key = (slug(f.key || label) || "field").replace(/-/g, "_");
      while (seen.has(key)) key += "_2";
      seen.add(key);
      const type = ["text", "textarea", "number", "currency", "date", "select", "multiselect", "checkbox", "email", "phone", "url"].includes(f.type) ? f.type : "text";
      out.customFields.push({
        key, label, type,
        options: ["select", "multiselect"].includes(type) ? [...new Set((f.options || []).map((o) => String(o).trim()).filter(Boolean))] : [],
        required: !!f.required, showInList: !!f.showInList, filterable: f.filterable !== false,
        section: String(f.section || "").trim(), helpText: String(f.helpText || "").trim(),
      });
    }
  }
  if (isObj(p.assignment)) out.assignment = { autoAssign: !!p.assignment.autoAssign, excludedUsers: Array.isArray(p.assignment.excludedUsers) ? p.assignment.excludedUsers.map(String) : [] };
  if (isObj(p.notifications)) out.notifications = p.notifications;
  if (isObj(p.revenue)) out.revenue = { enabled: p.revenue.enabled !== false, defaultInstallments: Math.max(1, Number(p.revenue.defaultInstallments) || 1) };
  if (isObj(p.ai)) {
    out.ai = {};
    if (typeof p.ai.model === "string") out.ai.model = p.ai.model.trim();
    if (isObj(p.ai.prompts)) {
      out.ai.prompts = {};
      for (const [k, v] of Object.entries(p.ai.prompts)) if (PROMPT_DEFS[k] && typeof v === "string") out.ai.prompts[k] = v;
    }
    if (typeof p.ai.autoScore === "boolean") out.ai.autoScore = p.ai.autoScore;
    if (isObj(p.ai.reviewMeeting)) out.ai.reviewMeeting = p.ai.reviewMeeting;
    if (isObj(p.ai.salesTraining)) out.ai.salesTraining = p.ai.salesTraining;
  }
  if (isObj(p.dashboardLayout)) {
    const cleanItems = (arr, allowed) => {
      if (!Array.isArray(arr)) return undefined;
      const seen = new Set();
      const res = [];
      for (const item of arr) {
        const id = String(item?.id || "").trim();
        if (!allowed.includes(id) || seen.has(id)) continue;
        seen.add(id);
        res.push({ id, enabled: item.enabled !== false });
      }
      return res;
    };
    const blocks = cleanItems(p.dashboardLayout.blocks, ["filter-bar", "kpi-grid", "lead-source", "top-products", "pipeline-matrix", "ai-summary"]);
    const kpis = cleanItems(p.dashboardLayout.kpis, ["total", "temp-1", "temp-2", "due-today", "no-remarks", "responded", "overdue", "qualified"]);
    const tabs = cleanItems(p.dashboardLayout.tabs, ["all", "unassigned", "reminders", "noRemarks", "won", "lost"]);
    out.dashboardLayout = {
      ...(blocks ? { blocks } : {}),
      ...(kpis ? { kpis } : {}),
      ...(tabs ? { tabs } : {}),
    };
  }
  if (p.developerConfig && typeof p.developerConfig === "object") {
    const dc = p.developerConfig;
    const cleanStrList = (arr) => (Array.isArray(arr) ? [...new Set(arr.map((x) => String(x || "").trim()).filter(Boolean))] : undefined);
    const outDc = {};
    if (Array.isArray(dc.hiddenModules)) outDc.hiddenModules = cleanStrList(dc.hiddenModules);
    if (Array.isArray(dc.moduleOrder)) outDc.moduleOrder = cleanStrList(dc.moduleOrder);
    if (Array.isArray(dc.hiddenLeadTabs)) outDc.hiddenLeadTabs = cleanStrList(dc.hiddenLeadTabs);
    if (dc.defaultPageSize !== undefined) outDc.defaultPageSize = Math.min(200, Math.max(10, Number(dc.defaultPageSize) || 50));
    if (dc.permissions && typeof dc.permissions === "object") {
      outDc.permissions = {
        allowCsvExport: dc.permissions.allowCsvExport !== false,
        allowBulkActions: dc.permissions.allowBulkActions !== false,
        allowEditPhone: dc.permissions.allowEditPhone !== false,
      };
    }
    out.developerConfig = outDc;
  }
  return out;
}

// Stages that `nextStages` would remove while leads are still in them: [{ _id: stageKey, n: leadCount }].
// Every path that saves stages (Settings screen, onboarding, AI assistant, undo) checks this first.
async function stagesInUse(nextStages) {
  if (!Array.isArray(nextStages)) return [];
  const current = await getSettings({ fresh: true });
  const keep = new Set(nextStages.map((s) => s.key));
  const removed = current.stages.filter((s) => !keep.has(s.key)).map((s) => s.key);
  if (!removed.length) return [];
  const { Lead } = require("../models");
  return Lead.aggregate([{ $match: { pipeline: { $in: removed } } }, { $group: { _id: "$pipeline", n: { $sum: 1 } } }]);
}

// Public (non-secret) view for the front-end bootstrap.
function publicView(s) {
  const { ai, onboarding, ...rest } = s;
  // `timezone` is the server's workspace timezone (TIMEZONE) so the UI formats dates/times the same way the backend counts "today".
  // `workspace` describes the SaaS workspace (plan, enabled features, limits, trial) so the UI can adapt.
  // `onboarding` only says whether the admin still has to answer the setup questions (the answers stay server-side).
  return { ...rest, ai: { autoScore: ai.autoScore !== false, reviewMeeting: ai.reviewMeeting, salesTraining: ai.salesTraining },
    onboarding: { completed: onboarding?.completed !== false, skipped: !!onboarding?.skipped },
    timezone: env.timezone, workspace: tenancy.publicWorkspace() };
}

module.exports = { getSettings, saveSettings, getPrompt, promptCatalog, interpolate, findStage, firstOpenStage, stageKeysOfType, findTemperature, sanitizePatch, stagesInUse, publicView, slug, env };
