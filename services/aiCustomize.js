// AI customization of a workspace's CRM: the onboarding questions and the "Customize with AI" assistant.
//
// The AI never edits code and never writes to the database itself. It only PROPOSES a change to the workspace's
// configuration (wording, pipeline stages, custom fields, lists, industry), through a tool whose input is checked by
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
const { TEMPLATES, templatePatch, industries } = require("../config/industryTemplates");

const FIELD_TYPES = ["text", "textarea", "number", "currency", "date", "select", "multiselect", "checkbox", "email", "phone", "url"];
const STAGE_TYPES = ["open", "won", "lost", "junk"];
const LIST_KEYS = ["sources", "products", "lostReasons"];
const LABEL_KEYS = ["lead", "leads", "product", "purchased", "rep"];
const LABEL_NAMES = { lead: "a lead (singular)", leads: "leads (plural)", product: "product / service", purchased: "won deals", rep: "sales person" };
const LIST_NAMES = { sources: "Lead source", products: "Product / service", lostReasons: "Lost reason" };
const LIMITS = { stagesMin: 3, stagesMax: 20, fields: 30, list: 40 };
const MAX_TOOL_ROUNDS = 6;
const CALL_TIMEOUT_MS = 120 * 1000;

const BUSINESS_TYPES = ["b2c", "b2b", "both"];
const TEAM_SIZES = ["1", "2-5", "6-20", "20+"];
const CURRENCIES = { INR: "₹", USD: "$", EUR: "€", GBP: "£", AED: "AED ", SAR: "SAR ", SGD: "S$", AUD: "A$", CAD: "C$", ZAR: "R" };

const clip = (v, n) => String(v ?? "").trim().slice(0, n);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

function dedupClipped(arr, maxLen, maxItems) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const val = clip(item, maxLen);
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parsePipelineText(text) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const parts = raw
    .split(/\s*(?:→|->|=>|\r?\n|,)\s*/)
    .map((s) => s.replace(/^\s*\d+\s*[.)\-:]\s*/, "").replace(/^[-•*]\s*/, "").trim())
    .filter(Boolean);
  return dedupClipped(parts, 40, LIMITS.stagesMax);
}

// ── Onboarding answers ──────────────────────────────────────────────────────
function cleanAnswers(a = {}) {
  const sources = dedupClipped(a.sources, 60, 20);
  let pipelineStages = Array.isArray(a.pipelineStages) ? dedupClipped(a.pipelineStages, 40, LIMITS.stagesMax) : [];
  if (!pipelineStages.length && typeof a.salesProcess === "string" && a.salesProcess.trim()) {
    const parsed = parsePipelineText(a.salesProcess);
    if (parsed.length >= LIMITS.stagesMin) pipelineStages = parsed;
  }
  const salesProcess = clip(a.salesProcess, 600) || (pipelineStages.length ? clip(pipelineStages.join(" → "), 600) : "");
  return {
    industry: TEMPLATES[a.industry] ? a.industry : "other",
    industryOther: clip(a.industryOther, 600),
    businessType: BUSINESS_TYPES.includes(a.businessType) ? a.businessType : "b2c",
    offering: clip(a.offering, 600),
    sources,
    pipelineStages,
    salesProcess,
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
  };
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
  return out;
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
  if (patch.labels) for (const [k, v] of Object.entries(patch.labels)) if (v.length > 40) p.push(`The label for ${LABEL_NAMES[k]} is longer than 40 characters.`);
  return p;
}

// raw: { industry?, labels?, stages?, customFields?, sources?, products?, lostReasons? } as written by the model (or a
// template). Returns { patch, problems }. Parts identical to the current settings are left out of the patch.
function buildPatch(raw, cur, { brand = {} } = {}) {
  const input = {};
  if (isObj(raw.labels)) input.labels = Object.fromEntries(LABEL_KEYS.filter((k) => typeof raw.labels[k] === "string").map((k) => [k, clip(raw.labels[k], 80)]));
  for (const k of ["stages", "customFields", ...LIST_KEYS]) if (Array.isArray(raw[k])) input[k] = raw[k];
  let patch;
  try { patch = S.sanitizePatch(keepHidden(input, cur)); } catch (e) { return { patch: null, problems: [e.message] }; }
  const industry = clip(raw.industry, 80);
  const b = { ...(industry ? { industry } : {}), ...brand };
  if (Object.keys(b).length) patch.brand = b;

  // drop no-op parts
  for (const k of Object.keys(patch)) {
    if (k === "brand" || k === "labels") {
      for (const kk of Object.keys(patch[k])) if (patch[k][kk] === cur[k]?.[kk]) delete patch[k][kk];
      if (!Object.keys(patch[k]).length) delete patch[k];
    } else if (JSON.stringify(patch[k]) === JSON.stringify(cur[k])) delete patch[k];
  }
  return { patch, problems: problemsOf(patch) };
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

const BLUEPRINT_SCHEMA = { type: "object", additionalProperties: false,
  required: ["summary", "industry", "labels", "stages", "customFields", "sources", "products", "lostReasons"],
  properties: { summary: str(), industry: str(), labels: LABELS_SCHEMA, stages: STAGES_SCHEMA, customFields: FIELDS_SCHEMA, sources: strList, products: strList, lostReasons: strList } };

const PROPOSE_TOOL = { type: "function", function: {
  name: "propose_changes",
  description: "Propose a change to this workspace's CRM configuration. The change is NOT applied: the admin reviews it and presses Apply. "
    + "For every part you change, send the COMPLETE new value (all items, in order, unchanged ones included). Send null for parts that stay as they are.",
  strict: true,
  parameters: { type: "object", additionalProperties: false,
    required: ["explanation", "industry", "labels", "stages", "customFields", "sources", "products", "lostReasons"],
    properties: {
      explanation: str("one or two sentences for the admin: what this change does"),
      industry: nullable(str("short description of the business")),
      labels: nullable(LABELS_SCHEMA), stages: nullable(STAGES_SCHEMA), customFields: nullable(FIELDS_SCHEMA),
      sources: nullable(strList), products: nullable(strList), lostReasons: nullable(strList),
    } },
} };

const OPEN_STAGE_COLORS = ["#3b82f6", "#06b6d4", "#8b5cf6", "#f59e0b", "#f97316", "#ec4899", "#14b8a6", "#6366f1"];
const TYPE_COLORS = { won: "#10b981", lost: "#ef4444", junk: "#94a3b8" };

function classifyStageLabel(label) {
  const s = String(label || "").trim();
  if (/\b(junk|irrelevant|spam|invalid|duplicate|wrong number|fake)\b/i.test(s)) return "junk";
  if (/\b(lost|not interested|rejected|dropped|cancelled|declined|unqualified|closed lost|looking for job)\b/i.test(s)) return "lost";
  if (/\b(won|enrolled|admitted|converted|closed won|purchase|purchased|ordered|delivered|issued|signed|po received|treatment started)\b/i.test(s) || /^(booked|started)$/i.test(s)) return "won";
  return "open";
}

function enforceStageTypeInvariants(stages) {
  if (stages.length < LIMITS.stagesMin) return stages;
  const counts = () => {
    const c = { open: 0, won: 0, lost: 0, junk: 0 };
    for (const s of stages) c[s.type] = (c[s.type] || 0) + 1;
    return c;
  };
  const setStageType = (idx, type) => {
    const s = stages[idx];
    s.type = type;
    s.color = type === "open" ? OPEN_STAGE_COLORS[idx % OPEN_STAGE_COLORS.length] : TYPE_COLORS[type];
    s.metaEvent = type === "won" ? (s.metaEvent || "Purchase") : (s.metaEvent === "Purchase" ? "" : (s.metaEvent || ""));
  };

  // 1. Ensure at least one open stage
  let c = counts();
  if (c.open === 0) {
    let idx = stages.findIndex((s) => s.type === "junk" && c.junk > 1);
    if (idx === -1) idx = stages.findIndex((s) => s.type === "lost" && c.lost > 1);
    if (idx === -1) idx = stages.findIndex((s) => s.type === "won" && c.won > 1);
    if (idx === -1) idx = 0;
    setStageType(idx, "open");
  }

  // 2. Ensure at least one won stage distinct from the sole open stage
  c = counts();
  if (c.won === 0) {
    const soleOpenIdx = c.open === 1 ? stages.findIndex((s) => s.type === "open") : -1;
    let idx = -1;
    for (let i = stages.length - 1; i >= 0; i--) {
      if (i !== soleOpenIdx && stages[i].type === "open") { idx = i; break; }
    }
    if (idx === -1) {
      for (let i = stages.length - 1; i >= 0; i--) {
        if (i !== soleOpenIdx && stages[i].type === "junk" && c.junk > 1) { idx = i; break; }
      }
    }
    if (idx === -1) {
      for (let i = stages.length - 1; i >= 0; i--) {
        if (i !== soleOpenIdx && stages[i].type === "lost" && c.lost > 1) { idx = i; break; }
      }
    }
    if (idx === -1) {
      for (let i = stages.length - 1; i >= 0; i--) {
        if (i !== soleOpenIdx && stages[i].type === "junk") { idx = i; break; }
      }
    }
    if (idx === -1) {
      for (let i = stages.length - 1; i >= 0; i--) {
        if (i !== soleOpenIdx) { idx = i; break; }
      }
    }
    if (idx !== -1) setStageType(idx, "won");
  }

  // 3. Ensure at least one lost stage without exceeding LIMITS.stagesMax
  c = counts();
  if (c.lost === 0) {
    if (stages.length < LIMITS.stagesMax) {
      stages.push({ key: "", label: "Lost", type: "lost", color: TYPE_COLORS.lost, metaEvent: "", notify: false });
    } else {
      const soleOpenIdx = c.open === 1 ? stages.findIndex((s) => s.type === "open") : -1;
      const soleWonIdx = c.won === 1 ? stages.findIndex((s) => s.type === "won") : -1;
      let idx = -1;
      for (let i = stages.length - 1; i >= 0; i--) {
        if (i !== soleOpenIdx && i !== soleWonIdx && stages[i].type === "junk") { idx = i; break; }
      }
      if (idx === -1) {
        for (let i = stages.length - 1; i >= 0; i--) {
          if (i !== soleOpenIdx && i !== soleWonIdx) { idx = i; break; }
        }
      }
      if (idx !== -1) setStageType(idx, "lost");
    }
  }

  return stages;
}

function stagesFromLabels(labels, referenceStages = []) {
  const cleaned = dedupClipped(labels, 40, LIMITS.stagesMax);
  const refByLabel = new Map(
    (Array.isArray(referenceStages) ? referenceStages : [])
      .filter((s) => s && s.label)
      .map((s) => [String(s.label).trim().toLowerCase(), s])
  );

  const stages = cleaned.map((label, idx) => {
    const ref = refByLabel.get(label.toLowerCase());
    const type = classifyStageLabel(label);
    const color = type === "open"
      ? (ref?.type === "open" && ref.color ? ref.color : OPEN_STAGE_COLORS[idx % OPEN_STAGE_COLORS.length])
      : TYPE_COLORS[type];
    return {
      key: ref?.key || "",
      label,
      type,
      color,
      metaEvent: type === "won" ? (ref?.metaEvent || "Purchase") : (ref?.metaEvent || ""),
      notify: !!ref?.notify,
    };
  });

  return enforceStageTypeInvariants(stages);
}

// ── Onboarding: answers → template → AI tailoring → proposal ───────────────
const BLUEPRINT_SYSTEM = `You design the setup of a sales CRM for a new customer. You get the customer's answers to the setup questions and a starting point built from a template for their industry. Return the complete setup as JSON with these parts:
- summary: 2-3 plain sentences for the customer saying what you set up and why. No markdown.
- industry: a short description of their business, e.g. "home nursing & elderly care".
- labels: lead / leads / product / purchased / rep = what this business calls an enquiry, the plural, what it sells, a won deal, and a salesperson. Short words.
- stages: 6-14 pipeline stages (or the exact ordered pipeline stages provided by the customer) following the sales steps the customer described. If the customer provided pipelineStages, preserve every stage label in their exact order and assign appropriate types and colours. Types: "open" (still being worked), "won" (at least one), "lost" (at least one), "junk" (for spam and irrelevant leads). Colours as #rrggbb. Keep the key from the starting point for a stage you keep or rename; use "" for a new stage.
- customFields: 4-12 fields a salesperson really fills in for this business, covering what the customer said they must capture. Types: text, textarea, number, currency, date, select, multiselect, checkbox, email, phone, url. select and multiselect need at least 2 options. Set showInList for the 2-3 most important fields. Use section to group related fields. Never ask for passwords, card or bank details, or government ID numbers. Name and phone number already exist on every record, so do not add them.
- sources: lead acquisition channels; if the customer provided leadSources, preserve their exact list of sources.
- products: what they sell, as short items (may be empty).
- lostReasons: 4-7 realistic reasons a deal is lost in this business.
Write in the language of the customer's answers.`;

function readableAnswers(a) {
  const ind = TEMPLATES[a.industry];
  return {
    industry: a.industry === "other" ? a.industryOther || "not specified" : `${ind.label}${a.industryOther ? ` — ${a.industryOther}` : ""}`,
    sellsTo: { b2c: "consumers", b2b: "businesses", both: "consumers and businesses" }[a.businessType],
    whatTheySell: a.offering || "not specified",
    leadSources: a.sources.length ? a.sources : "not specified",
    ...(a.pipelineStages?.length ? { pipelineStages: a.pipelineStages } : {}),
    salesSteps: a.pipelineStages?.length ? a.pipelineStages.join(" → ") : (a.salesProcess || "not specified"),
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
  if (a.pipelineStages?.length >= LIMITS.stagesMin) {
    raw.stages = stagesFromLabels(a.pipelineStages, t.stages || cur.stages);
  }
  return buildPatch(raw, cur, { brand: currencyBrand(a) });
}
const currencyBrand = (a) => (a.currency ? { currency: a.currency, currencySymbol: CURRENCIES[a.currency] } : {});

function mergeUserStages(userLabels, aiStages, fallbackRefStages) {
  const fallback = stagesFromLabels(userLabels, fallbackRefStages);
  const aiByLabel = new Map(
    (Array.isArray(aiStages) ? aiStages : [])
      .filter((s) => isObj(s) && s.label)
      .map((s) => [String(s.label).trim().toLowerCase(), s])
  );
  const merged = fallback.map((fbStage) => {
    const aiStage = aiByLabel.get(fbStage.label.toLowerCase());
    if (!aiStage) return fbStage;
    const type = STAGE_TYPES.includes(aiStage.type) ? aiStage.type : fbStage.type;
    const color = /^#[0-9a-f]{3,8}$/i.test(aiStage.color || "") ? aiStage.color : fbStage.color;
    return {
      ...fbStage,
      key: fbStage.key || clip(aiStage.key, 60),
      type,
      color,
    };
  });
  return enforceStageTypeInvariants(merged);
}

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
    if (a.sources.length) raw.sources = a.sources;
    if (a.pipelineStages?.length >= LIMITS.stagesMin) {
      raw.stages = mergeUserStages(a.pipelineStages, raw.stages, start.stages || cur.stages);
    }
    const { patch, problems } = buildPatch(raw, cur, { brand: currencyBrand(a) });
    if (patch && !problems.length) return { patch, summary: clip(raw.summary, 1000) };
    messages.push({ role: "assistant", content: m.content }, { role: "user", content: `Fix these problems and return the complete JSON again:\n- ${(problems.length ? problems : ["invalid setup"]).join("\n- ")}` });
  }
  throw fail(502, "The AI could not produce a valid setup.");
}

async function previewOnboarding(rawAnswers, user) {
  const { AiProposal } = require("../models");
  const a = cleanAnswers(rawAnswers);
  if (a.pipelineStages.length > 0 && a.pipelineStages.length < LIMITS.stagesMin) {
    throw fail(400, `The pipeline must have ${LIMITS.stagesMin}–${LIMITS.stagesMax} stages (it has ${a.pipelineStages.length}).`);
  }
  const cur = await S.getSettings({ fresh: true });
  const base = baseline(a, cur);
  if (!base.patch || base.problems.length) {
    throw fail(400, base.problems.join("; ") || "Invalid onboarding setup.");
  }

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
  if (!summary) summary = `A ${TEMPLATES[a.industry].label === "Other" ? "general" : TEMPLATES[a.industry].label} setup with its own pipeline, fields and lead sources.`;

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
  const profile = cur.onboarding?.answers && Object.keys(cur.onboarding.answers).length ? cur.onboarding.answers : null;
  return `You are the setup assistant inside a CRM. You help the admin of "${cur.brand.name}" adapt THEIR CRM's configuration to how their business works.

What you can change, only through the propose_changes tool:
- industry: a short description of the business (the CRM's other AI features use it)
- labels: what things are called. lead (singular), leads (plural), product, purchased (won deals), rep (salesperson)
- stages: the sales pipeline. Stage types: open (still being worked), won (a sale), lost, junk (not a real lead)
- customFields: extra fields on every record. Types: ${FIELD_TYPES.join(", ")}
- sources, products, lostReasons: simple lists

What you cannot do: read, change, delete or export leads, customers, messages, users or reports; change code, screens, plans, billing, integrations or API keys; see any other company's CRM. If asked, say briefly that it is outside what you can do and, where it helps, which Settings screen handles it.

How to work:
1. If a request is unclear, ask one short question instead of guessing.
2. Call propose_changes once with everything the request needs. For each part you change send the COMPLETE new value (all items in order, unchanged ones included); send null for the parts that stay the same.
3. Keep the "key" of every existing stage and field you keep or rename. A changed or missing key means the old item gets deleted. New items get key "".
4. Never remove a stage, field, option or list item unless the admin asked for that. A stage with leadCount > 0 cannot be removed.
5. Write labels and options in the admin's language, short (stages and labels up to 40 characters).
6. If the tool returns problems, fix them and call it again.
7. After a successful proposal, tell the admin in 1-3 short sentences what you prepared and that nothing changes until they press Apply (they can undo it afterwards). Do not repeat the JSON. No markdown headings.

Current configuration (leadCount = leads currently in that stage):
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
  for (const k of ["labels", "stages", "customFields", ...LIST_KEYS]) if (args[k] !== null && args[k] !== undefined) raw[k] = args[k];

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
  LIMITS, stagesFromLabels, parsePipelineText,
  buildPatch, describeChanges, problemsOf, editableView, baseline, BLUEPRINT_SCHEMA, PROPOSE_TOOL,
};
