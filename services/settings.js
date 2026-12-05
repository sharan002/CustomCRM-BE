const { Settings } = require("../models");
const { buildDefaultSettings, DEFAULT_PROMPTS, PROMPT_DEFS } = require("../config/defaults");
const env = require("../config/env");
const NAV = require("../config/navigation");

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

// Field definitions (lead custom fields and the fields of a custom module share one format).
function sanitizeFields(list) {
  const seen = new Set();
  const out = [];
  for (const f of list) {
    if (!isObj(f)) continue;
    const label = String(f.label || "").trim().slice(0, 80);
    if (!label) continue;
    let key = (slug(f.key || label) || "field").replace(/-/g, "_").slice(0, 60);
    while (seen.has(key)) key += "_2";
    seen.add(key);
    const type = NAV.FIELD_TYPES.includes(f.type) ? f.type : "text";
    out.push({
      key, label, type,
      options: ["select", "multiselect"].includes(type) ? [...new Set((Array.isArray(f.options) ? f.options : []).map((o) => String(o).trim().slice(0, 80)).filter(Boolean))].slice(0, 60) : [],
      required: !!f.required, showInList: !!f.showInList, filterable: f.filterable !== false,
      section: String(f.section || "").trim().slice(0, 60), helpText: String(f.helpText || "").trim().slice(0, 200),
    });
  }
  return out;
}

// Custom record modules (Patients, Properties, Site visits…): each gets a sidebar entry "mod:<key>" and a records screen.
function sanitizeModules(list) {
  const seen = new Set();
  const out = [];
  for (const m of list) {
    if (!isObj(m)) continue;
    const label = String(m.label || "").trim().slice(0, NAV.LIMITS.moduleLabel);
    if (!label) continue;
    const base = slug(m.key || label).slice(0, 36) || `module-${out.length + 1}`;
    let key = base;
    for (let n = 2; seen.has(key); n++) key = `${base}-${n}`;
    seen.add(key);
    const fields = sanitizeFields(Array.isArray(m.fields) ? m.fields : []);
    if (!fields.length) throw new Error(`Module "${label}" needs at least one field`);
    if (fields.length > NAV.LIMITS.moduleFields) throw new Error(`Module "${label}" has ${fields.length} fields (at most ${NAV.LIMITS.moduleFields})`);
    const roles = [...new Set((Array.isArray(m.roles) ? m.roles : ["admin", "user"]).filter((r) => NAV.MODULE_ROLES.includes(r)))];
    if (!roles.includes("admin")) roles.unshift("admin"); // admins always keep access, so they can manage the records
    const textual = fields.find((f) => ["text", "email", "phone"].includes(f.type));
    out.push({
      key, label,
      singular: String(m.singular || "").trim().slice(0, NAV.LIMITS.moduleLabel) || label,
      description: String(m.description || "").trim().slice(0, 200),
      icon: NAV.MODULE_ICONS.includes(m.icon) ? m.icon : NAV.DEFAULT_MODULE_ICON,
      roles,
      titleField: fields.some((f) => f.key === m.titleField) ? m.titleField : (textual || fields[0]).key,
      fields,
    });
  }
  if (out.length > NAV.LIMITS.modules) throw new Error(`At most ${NAV.LIMITS.modules} custom modules`);
  return out;
}

// Sidebar order / names / visibility. Items that are not listed keep their default place (so new screens still appear).
function sanitizeNavItems(list) {
  const seen = new Set();
  const out = [];
  for (const it of list) {
    if (!isObj(it)) continue;
    const id = String(it.id || "").trim();
    if (!NAV.isNavId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: String(it.label || "").trim().slice(0, NAV.LIMITS.navLabel), visible: it.visible !== false });
  }
  return out.slice(0, 80);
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
  if (Array.isArray(p.customFields)) out.customFields = sanitizeFields(p.customFields);
  if (Array.isArray(p.modules)) out.modules = sanitizeModules(p.modules);
  if (isObj(p.navigation) && Array.isArray(p.navigation.items)) out.navigation = { items: sanitizeNavItems(p.navigation.items) };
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
  // `extensions` = the published AI Studio pages and where they are served from (hidden when the plan has no Studio).
  const workspace = tenancy.publicWorkspace();
  const studioOn = !workspace || workspace.features?.studio !== false;
  const baseUrl = String(process.env.STUDIO_PUBLIC_URL || "").replace(/\/+$/, "");
  const extensions = studioOn && baseUrl && rest.extensions?.jobId ? { jobId: rest.extensions.jobId, pages: rest.extensions.pages || [], baseUrl } : { jobId: "", pages: [], baseUrl };
  return { ...rest, extensions, ai: { autoScore: ai.autoScore !== false, reviewMeeting: ai.reviewMeeting, salesTraining: ai.salesTraining },
    onboarding: { completed: onboarding?.completed !== false, skipped: !!onboarding?.skipped },
    timezone: env.timezone, workspace };
}

module.exports = { getSettings, saveSettings, getPrompt, promptCatalog, interpolate, findStage, firstOpenStage, stageKeysOfType, findTemperature, sanitizePatch, sanitizeFields, stagesInUse, publicView, slug, env };
