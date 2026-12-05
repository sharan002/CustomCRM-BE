// AI customization of a workspace's CRM: the onboarding questions and the "Customize with AI" assistant.
//
// The AI never edits code and never writes to the database itself. It only PROPOSES a change to the workspace's
// configuration (wording, pipeline stages, custom fields, lists, industry, custom modules and the sidebar menus), through
// a tool whose input is checked by
// the same validator as the Settings screen (services/settings.sanitizePatch) plus the rules below. Problems go back
// to the model so it can correct itself. The admin sees a readable diff and presses Apply; every apply saves the
// previous values first, so it can be undone.
//
// Isolation: every function here runs inside the request's workspace context (tenancy.runAs), so it reads and writes
// only that workspace's own database. The model is shown configuration and lead COUNTS per stage — never leads,
// customers, messages or users.
//
// Provider: the OpenAI-compatible key the workspace already uses for its other AI features (services/ai.js — its own
// key from Connectors, or the platform's shared key on plans that include AI).
const crypto = require("crypto");
const S = require("./settings");
const ai = require("./ai");
const tenancy = require("./tenancy");
const { TEMPLATES, templatePatch, industries, navigationFor } = require("../config/industryTemplates");
const NAV = require("../config/navigation");

const FIELD_TYPES = ["text", "textarea", "number", "currency", "date", "select", "multiselect", "checkbox", "email", "phone", "url"];
const STAGE_TYPES = ["open", "won", "lost", "junk"];
const LIST_KEYS = ["sources", "products", "lostReasons"];
const LABEL_KEYS = ["lead", "leads", "product", "purchased", "rep"];
const LABEL_NAMES = { lead: "a lead (singular)", leads: "leads (plural)", product: "product / service", purchased: "won deals", rep: "sales person" };
const LIST_NAMES = { sources: "Lead source", products: "Product / service", lostReasons: "Lost reason" };
const LIMITS = { stagesMin: 3, stagesMax: 12, fields: 30, list: 40 };
const MAX_TOOL_ROUNDS = 6;
const CALL_TIMEOUT_MS = 120 * 1000;

const BUSINESS_TYPES = ["b2c", "b2b", "both"];
const TEAM_SIZES = ["1", "2-5", "6-20", "20+"];
const CURRENCIES = { INR: "₹", USD: "$", EUR: "€", GBP: "£", AED: "AED ", SAR: "SAR ", SGD: "S$", AUD: "A$", CAD: "C$", ZAR: "R" };

const clip = (v, n) => String(v ?? "").trim().slice(0, n);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

// ── Onboarding answers ──────────────────────────────────────────────────────
function cleanAnswers(a = {}) {
  const list = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => clip(x, 60)).filter(Boolean))].slice(0, 20) : []);
  return {
    industry: TEMPLATES[a.industry] ? a.industry : "other",
    industryOther: clip(a.industryOther, 120),
    businessType: BUSINESS_TYPES.includes(a.businessType) ? a.businessType : "b2c",
    offering: clip(a.offering, 600),
    sources: list(a.sources),
    salesProcess: clip(a.salesProcess, 600),
    mustCapture: clip(a.mustCapture, 600),
    teamSize: TEAM_SIZES.includes(a.teamSize) ? a.teamSize : "2-5",
    currency: CURRENCIES[a.currency] ? a.currency : "",
  };
}

const questionnaire = () => ({
  industries: industries(),
  businessTypes: [{ key: "b2c", label: "Consumers (B2C)" }, { key: "b2b", label: "Businesses (B2B)" }, { key: "both", label: "Both" }],
  teamSizes: TEAM_SIZES,
  currencies: Object.keys(CURRENCIES),
});

// ── Views of the configuration ──────────────────────────────────────────────
// The part of the settings the AI may change, in the shape the model reads and writes.
function editableView(s) {
  return {
    industry: s.brand?.industry || "",
    labels: LABEL_KEYS.reduce((o, k) => ({ ...o, [k]: s.labels?.[k] || "" }), {}),
    stages: (s.stages || []).map(({ key, label, type, color }) => ({ key, label, type, color })),
    customFields: (s.customFields || []).map((f) => ({
      key: f.key, label: f.label, type: f.type, options: f.options || [], required: !!f.required,
      showInList: !!f.showInList, section: f.section || "", helpText: f.helpText || "",
    })),
    sources: s.sources || [], products: s.products || [], lostReasons: s.lostReasons || [],
    modules: (s.modules || []).map((m) => ({
      key: m.key, label: m.label, singular: m.singular, icon: m.icon, roles: m.roles, description: m.description || "", titleField: m.titleField,
      fields: m.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, options: f.options || [], required: !!f.required, showInList: !!f.showInList, section: f.section || "", helpText: f.helpText || "" })),
    })),
    navigation: effectiveNav(s).map(({ id, label, visible }) => ({ id, label, visible })),
  };
}

// ── Sidebar menus ───────────────────────────────────────────────────────────
// Every menu the workspace can show, in display order: listed items first (their order), then everything not listed
// in its default place. The front-end (src/lib/navigation.ts) applies the same rule.
function menuCatalog(s) {
  const t = tenancy.currentTenant();
  const featureOn = (m) => !m.feature || !t || t.features?.[m.feature] !== false;
  return [
    ...NAV.BUILTIN_MENUS.filter(featureOn).map((m) => ({ id: m.id, name: m.id === "leads" ? s.labels?.leads || m.label : m.id === "purchased" ? s.labels?.purchased || m.label : m.label, kind: "built-in", who: m.roles })),
    ...(s.modules || []).map((m) => ({ id: `mod:${m.key}`, name: m.label, kind: "custom module", who: m.roles })),
    ...((s.extensions && s.extensions.pages) || []).map((p) => ({ id: `ext:${p.id}`, name: p.title, kind: "AI Studio page", who: ["admin", "user", "hr"] })),
  ];
}
function effectiveNav(s) {
  const catalog = menuCatalog(s);
  const byId = new Map(catalog.map((m) => [m.id, m]));
  const listed = ((s.navigation && s.navigation.items) || []).filter((it) => byId.has(it.id));
  const seen = new Set(listed.map((it) => it.id));
  return [...listed, ...catalog.filter((m) => !seen.has(m.id)).map((m) => ({ id: m.id, label: "", visible: true }))]
    .map((it) => ({ ...byId.get(it.id), id: it.id, label: it.label || "", visible: it.visible !== false }));
}

// The settings as they would look with `patch` applied (objects merged, lists replaced — like saveSettings).
const overlay = (cur, patch) => ({ ...cur, ...patch, brand: { ...cur.brand, ...(patch.brand || {}) }, labels: { ...cur.labels, ...(patch.labels || {}) } });

// The current values of exactly the parts `patch` touches (for Undo and the stale-proposal check).
function snapshot(cur, patch) {
  const out = {};
  for (const k of Object.keys(patch)) {
    if (k === "brand" || k === "labels") {
      out[k] = {};
      for (const kk of Object.keys(patch[k])) out[k][kk] = cur[k]?.[kk] ?? "";
    } else out[k] = clone(cur[k]);
  }
  return out;
}
const hashOf = (cur, patch) => crypto.createHash("sha1").update(JSON.stringify(snapshot(cur, patch))).digest("hex");

// ── Turning model output into a safe settings patch ─────────────────────────
// Stages and fields keep the properties the model does not see (Meta event, notify switch, filterable) when their key
// matches an existing one.
function keepHidden(input, cur) {
  const out = { ...input };
  if (Array.isArray(input.stages)) {
    const old = new Map(cur.stages.map((s) => [s.key, s]));
    out.stages = input.stages.filter(isObj).map((s) => {
      const key = clip(s.key, 60);
      const prev = key && old.get(key);
      return prev
        ? { ...prev, label: s.label, type: s.type, color: s.color || prev.color, key }
        : { ...s, key, metaEvent: s.metaEvent ?? (s.type === "won" ? "Purchase" : ""), notify: false };
    });
  }
  if (Array.isArray(input.customFields)) {
    const old = new Map(cur.customFields.map((f) => [f.key, f]));
    out.customFields = input.customFields.filter(isObj).map((f) => {
      const key = clip(f.key, 60);
      const prev = key && old.get(key);
      return { ...f, key, filterable: prev ? prev.filterable !== false : f.filterable !== false };
    });
  }
  if (Array.isArray(input.modules)) {
    const old = new Map((cur.modules || []).map((m) => [m.key, m]));
    out.modules = input.modules.filter(isObj).map((m) => {
      const key = clip(m.key, 60);
      const prev = key && old.get(key);
      const oldFields = new Map(((prev && prev.fields) || []).map((f) => [f.key, f]));
      const fields = (Array.isArray(m.fields) ? m.fields : []).filter(isObj).map((f) => {
        const fk = clip(f.key, 60);
        const pf = fk && oldFields.get(fk);
        return { ...f, key: fk, filterable: pf ? pf.filterable !== false : true };
      });
      return { ...m, key, fields };
    });
  }
  return out;
}

// Puts modules the patch adds into the sidebar (after the existing modules, or after Leads) when the patch does not
// arrange the menus itself, so a new module is never hidden at the bottom of the list.
// Also used when the patch arranges the menus but cannot name a new module (its key only exists after validation).
function addedModuleIds(patch, cur) {
  if (!patch.modules) return [];
  const before = new Set((cur.modules || []).map((m) => m.key));
  return patch.modules.filter((m) => !before.has(m.key)).map((m) => `mod:${m.key}`);
}
function placeNewModules(patch, cur) {
  const items = patch.navigation ? patch.navigation.items.slice() : effectiveNav(cur).map(({ id, label, visible }) => ({ id, label, visible }));
  const missing = addedModuleIds(patch, cur).filter((id) => !items.some((it) => it.id === id));
  if (!missing.length) return;
  let at = -1;
  items.forEach((it, i) => { if (it.id.startsWith("mod:")) at = i; });
  if (at < 0) at = items.findIndex((it) => it.id === "leads");
  items.splice(at + 1, 0, ...missing.map((id) => ({ id, label: "", visible: true })));
  patch.navigation = { items };
}

// Business rules on top of sanitizePatch. Returns readable problems (sent back to the model so it can fix them).
function problemsOf(patch) {
  const p = [];
  if (patch.stages) {
    const n = patch.stages.length;
    if (n < LIMITS.stagesMin || n > LIMITS.stagesMax) p.push(`The pipeline must have ${LIMITS.stagesMin}–${LIMITS.stagesMax} stages (it has ${n}).`);
    for (const t of ["open", "won", "lost"]) if (!patch.stages.some((s) => s.type === t)) p.push(`The pipeline needs at least one stage of type "${t}".`);
    const seen = new Set();
    for (const s of patch.stages) {
      const l = s.label.toLowerCase();
      if (seen.has(l)) p.push(`Two stages are both called "${s.label}".`);
      seen.add(l);
      if (s.label.length > 40) p.push(`Stage label "${s.label.slice(0, 40)}…" is longer than 40 characters.`);
    }
  }
  if (patch.customFields) {
    if (patch.customFields.length > LIMITS.fields) p.push(`At most ${LIMITS.fields} custom fields (there are ${patch.customFields.length}).`);
    const seen = new Set();
    for (const f of patch.customFields) {
      const l = f.label.toLowerCase();
      if (seen.has(l)) p.push(`Two fields are both called "${f.label}".`);
      seen.add(l);
      if (["select", "multiselect"].includes(f.type) && f.options.length < 2) p.push(`Field "${f.label}" is a ${f.type} and needs at least 2 options.`);
      if (f.label.length > 60) p.push(`Field label "${f.label.slice(0, 60)}…" is longer than 60 characters.`);
    }
  }
  for (const k of LIST_KEYS) if (patch[k] && patch[k].length > LIMITS.list) p.push(`At most ${LIMITS.list} entries in ${k} (there are ${patch[k].length}).`);
  if (patch.modules) {
    const seen = new Set();
    for (const m of patch.modules) {
      const l = m.label.toLowerCase();
      if (seen.has(l)) p.push(`Two modules are both called "${m.label}".`);
      seen.add(l);
      const fl = new Set();
      for (const f of m.fields) {
        if (fl.has(f.label.toLowerCase())) p.push(`Module "${m.label}" has two fields called "${f.label}".`);
        fl.add(f.label.toLowerCase());
        if (["select", "multiselect"].includes(f.type) && f.options.length < 2) p.push(`Field "${f.label}" in module "${m.label}" is a ${f.type} and needs at least 2 options.`);
      }
    }
  }
  if (patch.labels) for (const [k, v] of Object.entries(patch.labels)) if (v.length > 40) p.push(`The label for ${LABEL_NAMES[k]} is longer than 40 characters.`);
  return p;
}

// raw: { industry?, labels?, stages?, customFields?, sources?, products?, lostReasons? } as written by the model (or a
// template). Returns { patch, problems }. Parts identical to the current settings are left out of the patch.
function buildPatch(raw, cur, { brand = {} } = {}) {
  const input = {};
  if (isObj(raw.labels)) input.labels = Object.fromEntries(LABEL_KEYS.filter((k) => typeof raw.labels[k] === "string").map((k) => [k, clip(raw.labels[k], 80)]));
  for (const k of ["stages", "customFields", "modules", ...LIST_KEYS]) if (Array.isArray(raw[k])) input[k] = raw[k];
  if (Array.isArray(raw.navigation)) input.navigation = { items: raw.navigation };
  else if (isObj(raw.navigation) && Array.isArray(raw.navigation.items)) input.navigation = raw.navigation;
  // the ids as sent (the validator silently drops ids it doesn't know, so check them before it does)
  const rawNavIds = input.navigation ? input.navigation.items.map((it) => String((isObj(it) && it.id) || "").trim()) : null;
  let patch;
  try { patch = S.sanitizePatch(keepHidden(input, cur)); } catch (e) { return { patch: null, problems: [e.message] }; }
  const industry = clip(raw.industry, 80);
  const b = { ...(industry ? { industry } : {}), ...brand };
  if (Object.keys(b).length) patch.brand = b;

  const added = new Set(addedModuleIds(patch, cur));
  placeNewModules(patch, cur);
  const navProblems = [];
  if (rawNavIds) {
    const catalog = menuCatalog(overlay(cur, patch)).map((m) => m.id);
    const known = new Set(catalog);
    const unknown = [...new Set(rawNavIds.filter((id) => !known.has(id)))];
    if (unknown.length) navProblems.push(`These menu ids do not exist: ${unknown.map((id) => id || '""').join(", ")}. Use only ids from the current navigation, or "mod:<key>" of an existing module (new modules are placed automatically).`);
    const sent = new Set(rawNavIds);
    const missing = catalog.filter((id) => !sent.has(id) && !added.has(id));
    if (missing.length) navProblems.push(`navigation must list every menu in the new order, hidden ones included. Missing: ${missing.join(", ")}.`);
  }
  if (patch.navigation) {
    const next = overlay(cur, patch);
    // a menu that is already shown in its default place with its default name is not stored
    if (JSON.stringify(effectiveNav(next).map(({ id, label, visible }) => ({ id, label, visible }))) === JSON.stringify(effectiveNav(cur).map(({ id, label, visible }) => ({ id, label, visible })))) delete patch.navigation;
  }

  // drop no-op parts
  for (const k of Object.keys(patch)) {
    if (k === "brand" || k === "labels") {
      for (const kk of Object.keys(patch[k])) if (patch[k][kk] === cur[k]?.[kk]) delete patch[k][kk];
      if (!Object.keys(patch[k]).length) delete patch[k];
    } else if (JSON.stringify(patch[k]) === JSON.stringify(cur[k])) delete patch[k];
  }
  return { patch, problems: [...problemsOf(patch), ...navProblems] };
}

// ── Readable diff ───────────────────────────────────────────────────────────
function describeChanges(cur, patch) {
  const out = [];
  const add = (kind, area, text) => out.push({ kind, area, text });
  const q = (s) => `“${s}”`;
  if (patch.brand) {
    if (patch.brand.industry !== undefined) add("change", "Business", `Industry: ${q(cur.brand.industry || "—")} → ${q(patch.brand.industry)}`);
    if (patch.brand.currency !== undefined) add("change", "Business", `Currency: ${cur.brand.currency || "—"} → ${patch.brand.currency}`);
  }
  if (patch.labels) for (const k of Object.keys(patch.labels)) add("change", "Wording", `${LABEL_NAMES[k][0].toUpperCase()}${LABEL_NAMES[k].slice(1)}: ${q(cur.labels[k])} → ${q(patch.labels[k])}`);
  if (patch.stages) {
    const old = new Map(cur.stages.map((s) => [s.key, s]));
    const next = new Set(patch.stages.map((s) => s.key));
    for (const s of patch.stages) {
      const o = old.get(s.key);
      if (!o) { add("add", "Pipeline", `New stage ${q(s.label)} (${s.type})`); continue; }
      if (o.label !== s.label) add("change", "Pipeline", `Stage ${q(o.label)} renamed to ${q(s.label)}`);
      if (o.type !== s.type) add("change", "Pipeline", `Stage ${q(s.label)}: type ${o.type} → ${s.type}`);
      if (o.color !== s.color) add("change", "Pipeline", `Stage ${q(s.label)}: new colour`);
    }
    for (const o of cur.stages) if (!next.has(o.key)) add("remove", "Pipeline", `Stage ${q(o.label)} removed`);
    const order = (arr) => arr.map((s) => s.key).filter((k) => old.has(k) && next.has(k)).join("|");
    if (order(cur.stages) !== order(patch.stages)) add("change", "Pipeline", "Stages reordered");
  }
  if (patch.customFields) {
    const old = new Map(cur.customFields.map((f) => [f.key, f]));
    const next = new Set(patch.customFields.map((f) => f.key));
    const opts = (f) => (f.options.length ? `: ${f.options.join(", ")}` : "");
    for (const f of patch.customFields) {
      const o = old.get(f.key);
      if (!o) { add("add", "Fields", `New field ${q(f.label)} (${f.type}${opts(f)})`); continue; }
      if (o.label !== f.label) add("change", "Fields", `Field ${q(o.label)} renamed to ${q(f.label)}`);
      if (o.type !== f.type) add("change", "Fields", `Field ${q(f.label)}: type ${o.type} → ${f.type}`);
      const added = f.options.filter((x) => !(o.options || []).includes(x));
      const removed = (o.options || []).filter((x) => !f.options.includes(x));
      if (added.length) add("add", "Fields", `Field ${q(f.label)}: new options ${added.join(", ")}`);
      if (removed.length) add("remove", "Fields", `Field ${q(f.label)}: options removed ${removed.join(", ")}`);
      if (!!o.required !== f.required) add("change", "Fields", `Field ${q(f.label)} is now ${f.required ? "required" : "optional"}`);
      if (!!o.showInList !== f.showInList) add("change", "Fields", `Field ${q(f.label)} ${f.showInList ? "shown" : "hidden"} as a list column`);
      if ((o.section || "") !== f.section || (o.helpText || "") !== f.helpText) add("change", "Fields", `Field ${q(f.label)}: section / help text updated`);
    }
    for (const o of cur.customFields) if (!next.has(o.key)) add("remove", "Fields", `Field ${q(o.label)} removed (values already saved on records are kept but hidden)`);
  }
  for (const k of LIST_KEYS) {
    if (!patch[k]) continue;
    const before = cur[k] || [];
    for (const x of patch[k]) if (!before.includes(x)) add("add", "Lists", `${LIST_NAMES[k]} ${q(x)} added`);
    for (const x of before) if (!patch[k].includes(x)) add("remove", "Lists", `${LIST_NAMES[k]} ${q(x)} removed`);
  }
  if (patch.modules) {
    const old = new Map((cur.modules || []).map((m) => [m.key, m]));
    const next = new Set(patch.modules.map((m) => m.key));
    for (const m of patch.modules) {
      const o = old.get(m.key);
      if (!o) { add("add", "Modules", `New module ${q(m.label)} with fields: ${m.fields.map((f) => f.label).join(", ")}`); continue; }
      if (o.label !== m.label) add("change", "Modules", `Module ${q(o.label)} renamed to ${q(m.label)}`);
      if (o.singular !== m.singular) add("change", "Modules", `Module ${q(m.label)}: one record is now called ${q(m.singular)}`);
      if (o.icon !== m.icon) add("change", "Modules", `Module ${q(m.label)}: new icon`);
      if ((o.roles || []).join() !== m.roles.join()) add("change", "Modules", `Module ${q(m.label)}: available to ${m.roles.join(", ")}`);
      const of = new Map(o.fields.map((f) => [f.key, f]));
      const nf = new Set(m.fields.map((f) => f.key));
      for (const f of m.fields) {
        const pf = of.get(f.key);
        if (!pf) add("add", "Modules", `${m.label}: new field ${q(f.label)} (${f.type})`);
        else if (JSON.stringify({ ...pf, filterable: true }) !== JSON.stringify({ ...f, filterable: true })) add("change", "Modules", `${m.label}: field ${q(f.label)} updated`);
      }
      for (const f of o.fields) if (!nf.has(f.key)) add("remove", "Modules", `${m.label}: field ${q(f.label)} removed (saved values are kept but hidden)`);
      if (o.fields.map((f) => f.key).filter((k) => nf.has(k)).join() !== m.fields.map((f) => f.key).filter((k) => of.has(k)).join()) add("change", "Modules", `${m.label}: fields reordered`);
    }
    for (const o of cur.modules || []) if (!next.has(o.key)) add("remove", "Modules", `Module ${q(o.label)} removed (its records are kept and come back if the module is added again with the same key)`);
  }
  if (patch.navigation) {
    const before = effectiveNav(cur);
    const after = effectiveNav(overlay(cur, patch));
    const b = new Map(before.map((m) => [m.id, m]));
    const shown = (m) => m.label || m.name;
    for (const m of after) {
      const o = b.get(m.id);
      if (!o) continue; // a new module's menu: already described under Modules
      if (o.visible && !m.visible) add("remove", "Menu", `${q(shown(o))} hidden from the sidebar`);
      if (!o.visible && m.visible) add("add", "Menu", `${q(shown(m))} shown in the sidebar`);
      if (o.label !== m.label) add("change", "Menu", m.label ? `Menu ${q(shown(o))} renamed to ${q(m.label)}` : `Menu ${q(shown(o))} back to its default name ${q(m.name)}`);
    }
    const order = (arr) => arr.filter((m) => m.visible && b.has(m.id)).map((m) => m.id).join("|");
    const keep = new Set(after.filter((m) => m.visible).map((m) => m.id));
    if (order(before.filter((m) => keep.has(m.id))) !== order(after)) add("change", "Menu", `Sidebar order: ${after.filter((m) => m.visible).map(shown).join(" → ")}`);
  }
  return out;
}

// ── Model calls ─────────────────────────────────────────────────────────────
// A stronger model for configuration work can be set platform-wide with AI_CUSTOMIZER_MODEL. It applies only to
// workspaces that use the platform's shared AI key; a workspace with its own key (and maybe its own endpoint) uses its
// own model choice, exactly like the CRM's other AI features.
async function customizerModel() {
  const ownKey = !!tenancy.store()?.config?.OPENAI_API_KEY;
  return (!ownKey && process.env.AI_CUSTOMIZER_MODEL) || (await ai.model());
}

// OpenAI-compatible endpoints differ a little. Retry once per known incompatibility instead of failing.
async function complete(params) {
  const client = ai.getClient(); // throws 503 when no AI key is available for this workspace
  let p = { ...params };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await client.chat.completions.create(p, { timeout: CALL_TIMEOUT_MS });
    } catch (e) {
      const msg = String(e?.message || "");
      if (e?.status === 400 && p.max_completion_tokens && /max_completion_tokens/i.test(msg)) {
        p = { ...p, max_tokens: p.max_completion_tokens }; delete p.max_completion_tokens; continue;
      }
      if (e?.status === 400 && p.response_format?.type === "json_schema" && /json_schema|response_format/i.test(msg)) {
        p = { ...p, response_format: { type: "json_object" } }; continue;
      }
      if (e?.status === 400 && p.tools?.some((t) => t.function?.strict) && /strict/i.test(msg)) {
        p = { ...p, tools: p.tools.map((t) => ({ ...t, function: { ...t.function, strict: undefined } })) }; continue;
      }
      throw aiFailure(e, p.model);
    }
  }
  throw aiFailure(null, p.model);
}

// Provider errors become 502 so the browser never mistakes an AI 401 for its own session expiring.
function aiFailure(e, model) {
  if (e?.status === 503 && /not configured/i.test(e.message || "")) return e;
  const st = e?.status;
  console.error("AI customize call failed:", st || "", e?.message || "unknown error");
  const message = st === 401 || st === 403 ? "The AI key was rejected. Check the OpenAI key in Connectors (or the platform AI key)."
    : st === 429 ? "The AI service is busy or out of credit. Try again in a minute, or check the OpenAI account's billing."
    : st === 404 ? `The AI model "${model}" is not available for this key. Check the model name.`
    : st === 400 ? `The AI service refused the request: ${clip(e?.message, 200)}`
    : "The AI service could not be reached. Try again in a minute.";
  return fail(502, message);
}

// ── JSON schemas (OpenAI strict mode: every property required, additionalProperties false) ──
const str = (description) => (description ? { type: "string", description } : { type: "string" });
const strList = { type: "array", items: { type: "string" } };
const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const LABELS_SCHEMA = { type: "object", additionalProperties: false, required: LABEL_KEYS, properties: {
  lead: str("singular, e.g. Lead / Patient enquiry"), leads: str("plural"), product: str("what they sell"),
  purchased: str("won deals, e.g. Admitted / Booked"), rep: str("the salesperson, e.g. Counsellor"),
} };
const STAGES_SCHEMA = { type: "array", items: { type: "object", additionalProperties: false, required: ["key", "label", "type", "color"], properties: {
  key: str("the existing key when keeping or renaming a stage; empty string for a new stage"),
  label: str(), type: { type: "string", enum: STAGE_TYPES }, color: str("#rrggbb"),
} } };
const FIELDS_SCHEMA = { type: "array", items: { type: "object", additionalProperties: false,
  required: ["key", "label", "type", "options", "required", "showInList", "section", "helpText"], properties: {
    key: str("the existing key when keeping or renaming a field; empty string for a new field"),
    label: str(), type: { type: "string", enum: FIELD_TYPES }, options: { ...strList, description: "choices for select / multiselect, else []" },
    required: { type: "boolean" }, showInList: { type: "boolean", description: "show as a column in the leads list" },
    section: str("group name on the form, or empty"), helpText: str("short hint, or empty"),
  } } };

const MODULES_SCHEMA = { type: "array", items: { type: "object", additionalProperties: false,
  required: ["key", "label", "singular", "icon", "roles", "description", "titleField", "fields"], properties: {
    key: str("the existing key when keeping or renaming a module; empty string for a new module"),
    label: str("plural menu name, e.g. Patients"), singular: str("one record, e.g. Patient"),
    icon: { type: "string", enum: NAV.MODULE_ICONS },
    roles: { type: "array", items: { type: "string", enum: NAV.MODULE_ROLES }, description: "who can open it: admin, user (sales team), hr" },
    description: str("one short line, or empty"),
    titleField: str("key of the field that names a record (e.g. patient_name); empty to use the first text field"),
    fields: { ...FIELDS_SCHEMA, description: "the fields of one record, in form order" },
  } } };
const NAV_SCHEMA = { type: "array", description: "every menu, in sidebar order", items: { type: "object", additionalProperties: false, required: ["id", "label", "visible"], properties: {
  id: str("menu id from the current navigation, or mod:<key> for a module"),
  label: str("custom menu name, or empty for the default name"), visible: { type: "boolean" },
} } };

const BLUEPRINT_SCHEMA = { type: "object", additionalProperties: false,
  required: ["summary", "industry", "labels", "stages", "customFields", "sources", "products", "lostReasons", "modules"],
  properties: { summary: str(), industry: str(), labels: LABELS_SCHEMA, stages: STAGES_SCHEMA, customFields: FIELDS_SCHEMA, sources: strList, products: strList, lostReasons: strList, modules: MODULES_SCHEMA } };

const PROPOSE_TOOL = { type: "function", function: {
  name: "propose_changes",
  description: "Propose a change to this workspace's CRM configuration. The change is NOT applied: the admin reviews it and presses Apply. "
    + "For every part you change, send the COMPLETE new value (all items, in order, unchanged ones included). Send null for parts that stay as they are.",
  strict: true,
  parameters: { type: "object", additionalProperties: false,
    required: ["explanation", "industry", "labels", "stages", "customFields", "sources", "products", "lostReasons", "modules", "navigation"],
    properties: {
      explanation: str("one or two sentences for the admin: what this change does"),
      industry: nullable(str("short description of the business")),
      labels: nullable(LABELS_SCHEMA), stages: nullable(STAGES_SCHEMA), customFields: nullable(FIELDS_SCHEMA),
      sources: nullable(strList), products: nullable(strList), lostReasons: nullable(strList),
      modules: nullable(MODULES_SCHEMA), navigation: nullable(NAV_SCHEMA),
    } },
} };

// ── Onboarding: answers → template → AI tailoring → proposal ───────────────
const BLUEPRINT_SYSTEM = `You design the setup of a sales CRM for a new customer. You get the customer's answers to the setup questions and a starting point built from a template for their industry. Return the complete setup as JSON with these parts:
- summary: 2-3 plain sentences for the customer saying what you set up and why. No markdown.
- industry: a short description of their business, e.g. "home nursing & elderly care".
- labels: lead / leads / product / purchased / rep = what this business calls an enquiry, the plural, what it sells, a won deal, and a salesperson. Short words.
- stages: 5-9 pipeline stages in order, following the sales steps the customer described. Types: "open" (still being worked), "won" (exactly one), "lost" (one), "junk" (one, for spam and wrong numbers). Colours as #rrggbb. Keep the key from the starting point for a stage you keep or rename; use "" for a new stage.
- customFields: 4-12 fields a salesperson really fills in for this business, covering what the customer said they must capture. Types: text, textarea, number, currency, date, select, multiselect, checkbox, email, phone, url. select and multiselect need at least 2 options. Set showInList for the 2-3 most important fields. Use section to group related fields. Never ask for passwords, card or bank details, or government ID numbers. Name and phone number already exist on every record, so do not add them.
- sources: where their leads come from, starting from the customer's answer.
- products: what they sell, as short items (may be empty).
- lostReasons: 4-7 realistic reasons a deal is lost in this business.
- modules: 0-4 record types this business manages besides enquiries, each with its own menu and form — for example Patients and Care visits for a nursing agency (a clinical CRM), Properties and Site visits for real estate, Students and Batches for a coaching institute. Start from the starting point's modules and keep their keys; add or adjust modules for what the customer described; use "" as key for a new module. Each module needs 3-15 fields (same field types and rules as customFields, including a required name-like text field), a singular name, an icon from the allowed list and roles (admin, user = sales team, hr). Clinical or personal records should not be open to roles that do not need them.
Write in the language of the customer's answers.`;

function readableAnswers(a) {
  const ind = TEMPLATES[a.industry];
  return {
    industry: a.industry === "other" ? a.industryOther || "not specified" : `${ind.label}${a.industryOther ? ` — ${a.industryOther}` : ""}`,
    sellsTo: { b2c: "consumers", b2b: "businesses", both: "consumers and businesses" }[a.businessType],
    whatTheySell: a.offering || "not specified",
    leadSources: a.sources.length ? a.sources : "not specified",
    salesSteps: a.salesProcess || "not specified",
    mustCaptureForEachLead: a.mustCapture || "not specified",
    teamSize: a.teamSize,
  };
}

// The deterministic starting point: the industry template plus the answers that need no AI.
function baseline(a, cur) {
  const t = templatePatch(a.industry);
  const raw = { ...t, industry: t.brand?.industry || "" };
  if (a.industry === "other" && a.industryOther) raw.industry = a.industryOther;
  if (a.sources.length) raw.sources = a.sources;
  raw.modules = t.modules || [];
  return finishSetup(buildPatch(raw, cur, { brand: currencyBrand(a) }), cur);
}

// Onboarding sets up the whole sidebar: modules the setup keeps → menus after Leads. Modules that already hold records
// are never dropped by a setup (their records would disappear from view).
async function keepUsedModules(patch, cur) {
  if (!patch || !patch.modules || !(cur.modules || []).length) return;
  const { ModuleRecord } = require("../models");
  const used = new Set(await ModuleRecord.distinct("module"));
  const keys = new Set(patch.modules.map((m) => m.key));
  const kept = cur.modules.filter((m) => used.has(m.key) && !keys.has(m.key)).map(clone);
  if (!kept.length) return;
  // stay within the module limit: modules with records first, then the new setup's modules
  const room = Math.max(0, NAV.LIMITS.modules - kept.length);
  patch.modules = [...patch.modules.slice(0, room), ...kept];
}
function finishSetup(res, cur) {
  if (!res.patch) return res;
  delete res.patch.navigation;
  const mods = res.patch.modules || cur.modules || [];
  const nav = S.sanitizePatch({ navigation: navigationFor(mods) }).navigation;
  if (JSON.stringify(nav) !== JSON.stringify(cur.navigation || { items: [] })) res.patch.navigation = nav;
  return res;
}
const currencyBrand = (a) => (a.currency ? { currency: a.currency, currencySymbol: CURRENCIES[a.currency] } : {});

async function generateBlueprint(a, cur, start) {
  const messages = [
    { role: "system", content: BLUEPRINT_SYSTEM },
    { role: "user", content: JSON.stringify({ answers: readableAnswers(a), startingPoint: editableView(overlay(cur, start)) }, null, 2) },
  ];
  const model = await customizerModel();
  for (let round = 0; round < 2; round++) {
    const res = await complete({ model, messages, max_completion_tokens: 12000,
      response_format: { type: "json_schema", json_schema: { name: "crm_setup", strict: true, schema: BLUEPRINT_SCHEMA } } });
    const m = res.choices?.[0]?.message;
    if (!m || m.refusal) throw fail(422, "The AI declined to build this setup.");
    if (res.choices[0].finish_reason === "length") throw fail(502, "The AI response was cut off.");
    let raw;
    try { raw = JSON.parse(m.content || ""); } catch { raw = null; }
    if (!isObj(raw)) {
      messages.push({ role: "assistant", content: m.content || "" }, { role: "user", content: "That was not valid JSON. Return only the JSON object." });
      continue;
    }
    const { patch, problems } = finishSetup(buildPatch(raw, cur, { brand: currencyBrand(a) }), cur);
    if (patch && !problems.length) return { patch, summary: clip(raw.summary, 1000) };
    messages.push({ role: "assistant", content: m.content }, { role: "user", content: `Fix these problems and return the complete JSON again:\n- ${(problems.length ? problems : ["invalid setup"]).join("\n- ")}` });
  }
  throw fail(502, "The AI could not produce a valid setup.");
}

async function previewOnboarding(rawAnswers, user) {
  const { AiProposal } = require("../models");
  const a = cleanAnswers(rawAnswers);
  const cur = await S.getSettings({ fresh: true });
  const base = baseline(a, cur);
  if (!base.patch) throw fail(500, `Template error: ${base.problems.join("; ")}`);

  let patch = base.patch, summary = "", source = "template", notice = "";
  if (ai.isConfigured()) {
    try {
      ({ patch, summary } = await generateBlueprint(a, cur, base.patch));
      source = "ai";
    } catch (e) {
      notice = `${e.message} Showing the standard ${TEMPLATES[a.industry].label} setup instead — you can fine-tune it later in Settings or with the AI assistant.`;
    }
  } else {
    notice = "AI is not set up for this workspace, so this is the standard setup for your industry. You can change everything later in Settings.";
  }
  if (!summary) summary = `A ${TEMPLATES[a.industry].label === "Other" ? "general" : TEMPLATES[a.industry].label} setup with its own pipeline, fields${(patch.modules || []).length ? ", modules" : ""} and lead sources.`;
  if (patch.modules) {
    await keepUsedModules(patch, cur);
    Object.assign(patch, finishSetup({ patch: { modules: patch.modules } }, cur).patch);
  }

  const changes = describeChanges(cur, patch);
  // older onboarding previews of this admin are replaced by the new one
  await AiProposal.updateMany({ user, source: "onboarding", status: "pending" }, { $set: { status: "discarded" } });
  const doc = await AiProposal.create({
    user, source: "onboarding", request: JSON.stringify(a), explanation: summary, patch, changes,
    removals: changes.some((c) => c.kind === "remove"), baseHash: hashOf(cur, patch),
  });
  return { proposalId: String(doc._id), source, summary, notice, preview: editableView(overlay(cur, patch)) };
}

async function applyOnboarding(proposalId, user) {
  const { AiProposal } = require("../models");
  const prop = await findPending(proposalId, "onboarding");
  await applyProposalDoc(prop, user, { confirmRemovals: true, reason: "onboarding" });
  let answers = {};
  try { answers = JSON.parse(prop.request || "{}"); } catch { /* keep {} */ }
  await S.saveSettings({ onboarding: { completed: true, skipped: false, completedAt: new Date().toISOString(), answers } }, user);
  await AiProposal.updateMany({ user, source: "onboarding", status: "pending" }, { $set: { status: "discarded" } });
  return S.getSettings({ fresh: true });
}

async function skipOnboarding(user) {
  await S.saveSettings({ onboarding: { completed: true, skipped: true, completedAt: new Date().toISOString() } }, user);
  return S.getSettings({ fresh: true });
}

// ── Assistant ───────────────────────────────────────────────────────────────
function assistantSystem(cur, counts) {
  const view = editableView(cur);
  view.stages = view.stages.map((s) => ({ ...s, leadCount: counts[s.key] || 0 }));
  view.navigation = effectiveNav(cur).map(({ id, name, kind, label, visible, who }) => ({ id, defaultName: name, kind, label, visible, openTo: who }));
  const profile = cur.onboarding?.answers && Object.keys(cur.onboarding.answers).length ? cur.onboarding.answers : null;
  return `You are the setup assistant inside a CRM. You help the admin of "${cur.brand.name}" adapt THEIR CRM's configuration to how their business works.

What you can change, only through the propose_changes tool:
- industry: a short description of the business (the CRM's other AI features use it)
- labels: what things are called. lead (singular), leads (plural), product, purchased (won deals), rep (salesperson)
- stages: the sales pipeline. Stage types: open (still being worked), won (a sale), lost, junk (not a real lead)
- customFields: extra fields on every record. Types: ${FIELD_TYPES.join(", ")}
- sources, products, lostReasons: simple lists
- modules: custom record types with their own sidebar menu, list and form (e.g. Patients, Appointments, Properties, Site visits, Projects). Each has key, label (plural), singular, icon (${NAV.MODULE_ICONS.join(", ")}), roles (admin, user = sales team, hr), description, titleField and fields (same field types as customFields)
- navigation: the sidebar — order of the menus, a custom name for any menu (label, "" = default name) and whether it is shown (visible). Ids: the built-in screens listed in the current navigation, "mod:<key>" for a module, "ext:<id>" for an AI Studio page. Settings, Connectors and Plan are always shown and are not in this list. Hiding a menu only removes it from the sidebar; it does not delete data or change who may use it.

What you cannot do: read, change, delete or export leads, records, customers, messages, users or reports; write code or build new kinds of screens (a module is always a list + form); change plans, billing, integrations or API keys; see any other company's CRM. If asked for a screen with custom logic, calculations or layouts, say that the admin can request it in AI Studio (sidebar → AI Studio, when their plan includes it). For anything else outside your scope, say so briefly and, where it helps, which Settings screen handles it.

How to work:
1. If a request is unclear, ask one short question instead of guessing.
2. Call propose_changes once with everything the request needs. For each part you change send the COMPLETE new value (all items in order, unchanged ones included); send null for the parts that stay the same.
3. Keep the "key" of every existing stage, field and module you keep or rename. A changed or missing key means the old item gets deleted. New items get key "".
4. Never remove a stage, field, option, list item or module unless the admin asked for that. A stage with leadCount > 0 cannot be removed. To take a menu out of the sidebar, prefer hiding it (visible: false).
5. For navigation send every menu in the new order (all of them, hidden ones included). A new module you add is placed in the sidebar automatically when you leave navigation null.
6. Write labels and options in the admin's language, short (stages, labels, menus and modules up to 40 characters).
7. If the tool returns problems, fix them and call it again.
8. After a successful proposal, tell the admin in 1-3 short sentences what you prepared and that nothing changes until they press Apply (they can undo it afterwards). Do not repeat the JSON. No markdown headings.

Current configuration (leadCount = leads currently in that stage; navigation = the sidebar in order):
${JSON.stringify(view, null, 1)}${profile ? `\n\nBusiness profile from the setup questions:\n${JSON.stringify(profile, null, 1)}` : ""}`;
}

async function leadCounts() {
  const { Lead } = require("../models");
  const rows = await Lead.aggregate([{ $group: { _id: "$pipeline", n: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r) => [r._id, r.n]));
}

async function proposeFromTool(argsJson, { cur, user, request }) {
  const { AiProposal } = require("../models");
  let args;
  try { args = JSON.parse(argsJson || "{}"); } catch { return { result: { ok: false, problems: ["The arguments were not valid JSON."] } }; }
  if (!isObj(args)) return { result: { ok: false, problems: ["The arguments must be an object."] } };
  const raw = {};
  if (typeof args.industry === "string") raw.industry = args.industry;
  for (const k of ["labels", "stages", "customFields", "modules", "navigation", ...LIST_KEYS]) if (args[k] !== null && args[k] !== undefined) raw[k] = args[k];

  const { patch, problems } = buildPatch(raw, cur);
  if (!patch || problems.length) return { result: { ok: false, problems } };
  const changes = describeChanges(cur, patch);
  if (!Object.keys(patch).length || !changes.length) return { result: { ok: false, problems: ["This is identical to the current configuration, so nothing would change."] } };
  const used = patch.stages ? await S.stagesInUse(patch.stages) : [];
  if (used.length) {
    return { result: { ok: false, problems: [`These stages still contain leads and cannot be removed: ${used.map((u) => `${u._id} (${u.n} leads)`).join(", ")}. Keep them with the same key, or tell the admin to move those leads first (Settings → Pipeline).`] } };
  }
  const removals = changes.some((c) => c.kind === "remove");
  const doc = await AiProposal.create({
    user, source: "assistant", request: clip(request, 2000), explanation: clip(args.explanation, 1500),
    patch, changes, removals, baseHash: hashOf(cur, patch),
  });
  return {
    doc,
    result: { ok: true, proposalId: String(doc._id), changes: changes.map((c) => c.text), removesSomething: removals,
      status: "Proposed only. Nothing is applied until the admin presses Apply." },
  };
}

// history: earlier turns of this chat [{ role: "user" | "assistant", content }], already sanitized by the route.
async function runAssistant({ message, history, user }) {
  const cur = await S.getSettings({ fresh: true });
  const messages = [{ role: "system", content: assistantSystem(cur, await leadCounts()) }, ...history, { role: "user", content: message }];
  const model = await customizerModel();
  const proposals = [];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const res = await complete({ model, messages, tools: [PROPOSE_TOOL], max_completion_tokens: 8000 });
    const choice = res.choices?.[0];
    const m = choice?.message;
    if (!m) throw fail(502, "The AI returned an empty answer. Try again.");
    if (m.refusal) return { reply: m.refusal, proposals: await publicProposals(proposals) };
    const calls = (m.tool_calls || []).filter((c) => c && c.type === "function");
    if (!calls.length) {
      const text = clip(m.content, 4000) || (choice.finish_reason === "length" ? "The answer was cut off — try a smaller request." : "");
      return { reply: text || (proposals.length ? "I've prepared the change below. Nothing is applied until you press Apply." : "Could you say a bit more about what you'd like to change?"), proposals: await publicProposals(proposals) };
    }
    messages.push({ role: "assistant", content: m.content || null, tool_calls: calls });
    for (const call of calls) {
      let out;
      if (call.function?.name !== "propose_changes") out = { result: { ok: false, problems: [`Unknown tool "${call.function?.name}". Use propose_changes.`] } };
      else out = await proposeFromTool(call.function.arguments, { cur, user, request: message });
      if (out.doc) {
        // a newer proposal in the same answer replaces the earlier one (they would conflict when applied)
        for (const p of proposals) await p.updateOne({ $set: { status: "discarded" } });
        proposals.length = 0;
        proposals.push(out.doc);
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(out.result) });
    }
  }
  return { reply: proposals.length ? "I've prepared the change below. Nothing is applied until you press Apply." : "I couldn't complete that request. Try describing the change in simpler steps.", proposals: await publicProposals(proposals) };
}

async function publicProposals(docs) {
  return docs.map((d) => toPublic(d));
}
const toPublic = (d) => ({ id: String(d._id), explanation: d.explanation, changes: d.changes, removals: d.removals, status: d.status, createdAt: d.createdAt });

// ── Apply / discard / undo ──────────────────────────────────────────────────
async function findPending(id, source) {
  const { AiProposal } = require("../models");
  if (!/^[a-f0-9]{24}$/i.test(String(id || ""))) throw fail(404, "This proposal does not exist.");
  const prop = await AiProposal.findById(id);
  if (!prop || prop.source !== source) throw fail(404, "This proposal does not exist.");
  if (prop.status !== "pending") throw fail(409, prop.status === "applied" ? "This change has already been applied." : "This proposal was discarded. Ask the assistant again.");
  return prop;
}

async function applyPatch({ patch, by, reason, proposalId = null, confirmRemovals = false }) {
  const { ConfigVersion } = require("../models");
  const cur = await S.getSettings({ fresh: true });
  const changes = describeChanges(cur, patch);
  if (changes.some((c) => c.kind === "remove") && !confirmRemovals) throw fail(409, "This change removes items. Confirm the removal to apply it.", { needsConfirmation: true });
  if (patch.stages) {
    const used = await S.stagesInUse(patch.stages);
    if (used.length) throw fail(409, `Move the leads out of these stages before removing them: ${used.map((u) => `${u._id} (${u.n})`).join(", ")}`, { stagesInUse: used });
  }
  const version = await ConfigVersion.create({ by, reason, proposalId, before: snapshot(cur, patch), after: patch, changes });
  const settings = await S.saveSettings(patch, by);
  audit(by, `settings.ai_${reason}`, { changes: changes.length, version: String(version._id) });
  return { version, settings, changes };
}

async function applyProposalDoc(prop, user, { confirmRemovals, reason }) {
  const cur = await S.getSettings({ fresh: true });
  if (hashOf(cur, prop.patch) !== prop.baseHash) {
    throw fail(409, "The settings changed after this was proposed, so it could overwrite newer edits. Ask the assistant again.", { stale: true });
  }
  const out = await applyPatch({ patch: prop.patch, by: user, reason, proposalId: prop._id, confirmRemovals });
  prop.status = "applied"; prop.appliedAt = new Date(); prop.versionId = out.version._id;
  await prop.save();
  return out;
}

async function applyProposal(id, user, { confirmRemovals = false } = {}) {
  const prop = await findPending(id, "assistant");
  const { settings, changes } = await applyProposalDoc(prop, user, { confirmRemovals, reason: "assistant" });
  return { settings, changes };
}

async function discardProposal(id) {
  const prop = await findPending(id, "assistant");
  prop.status = "discarded";
  await prop.save();
}

async function history() {
  const { ConfigVersion } = require("../models");
  const rows = await ConfigVersion.find().sort({ createdAt: -1 }).limit(15).select("by reason changes createdAt undoneAt undoneBy").lean();
  return rows.map((r) => ({ id: String(r._id), by: r.by, reason: r.reason, changes: r.changes, createdAt: r.createdAt, undoneAt: r.undoneAt, undoneBy: r.undoneBy }));
}

// Restores the values from before the most recent AI change that is not undone yet.
async function undoLast(user) {
  const { ConfigVersion } = require("../models");
  const v = await ConfigVersion.findOne({ undoneAt: null }).sort({ createdAt: -1 });
  if (!v) throw fail(404, "There is no AI change to undo.");
  const patch = S.sanitizePatch(clone(v.before)); // `before` holds only the parts that change touched
  if (patch.stages) {
    const used = await S.stagesInUse(patch.stages);
    if (used.length) throw fail(409, `Undo would remove stages that now contain leads: ${used.map((u) => `${u._id} (${u.n})`).join(", ")}. Move those leads first.`, { stagesInUse: used });
  }
  const settings = await S.saveSettings(patch, user);
  v.undoneAt = new Date(); v.undoneBy = user;
  await v.save();
  audit(user, "settings.ai_undo", { version: String(v._id) });
  return { settings, undone: { id: String(v._id), changes: v.changes } };
}

function audit(by, action, details) {
  if (!tenancy.isReady()) return;
  require("../models/platform").audit(by, action, { tenant: tenancy.currentTenant(), details }).catch(() => {});
}

module.exports = {
  questionnaire, cleanAnswers, previewOnboarding, applyOnboarding, skipOnboarding,
  runAssistant, applyProposal, discardProposal, history, undoLast,
  // exported for tests / other callers
  buildPatch, describeChanges, problemsOf, editableView, effectiveNav, menuCatalog, baseline, BLUEPRINT_SCHEMA, PROPOSE_TOOL,
};
