// Fetches a company's public website and infers business needs, CRM lead sources, and ordered pipeline stages.
const ai = require("./ai");
const { INDUSTRY_KEYS } = require("../config/industryTemplates");

const BLOCKED_HOSTS = new Set([
  "localhost",
  "0.0.0.0",
  "::",
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:0",
  "0:0:0:0:0:0:0:1",
]);
const VALID_INDUSTRIES = new Set(INDUSTRY_KEYS);
const VALID_BUSINESS_TYPES = new Set(["b2c", "b2b", "both"]);

const GENERIC_NAV_WORDS = new Set([
  "home", "about", "about us", "contact", "contact us", "blog", "blogs", "courses", "course",
  "services", "service", "products", "product", "faq", "faqs", "privacy", "privacy policy",
  "terms", "terms of service", "terms and conditions", "terms & conditions", "login", "log in",
  "sign up", "signup", "sign in", "signin", "register", "submit", "menu", "main menu", "search",
  "careers", "career", "gallery", "testimonials", "testimonial", "read more", "learn more",
  "know more", "view more", "see more", "view all", "explore", "welcome", "navigation", "nav",
  "footer", "header", "sitemap", "site map", "cookie policy", "cookies", "support", "help",
  "pricing", "plans", "features", "overview", "portfolio", "team", "our team", "news", "events",
  "download", "downloads", "apply now", "book now", "get started", "click here", "follow us",
  "copyright", "all rights reserved", "back to top", "resources", "media", "updates", "reviews",
  "clients", "partners", "locations", "branches", "curriculum", "faculty", "results", "batches",
  "admissions", "admission", "programs", "program", "enquiry", "inquiry", "enquire now",
]);

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".local")) return true;
  if (/^0{1,4}(:0{1,4}){6}:0{0,3}[01]$/.test(host)) return true;

  const mappedHex = host.match(/^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateOrLocalHost(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  const mappedDotted = host.match(/^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d+\.\d+\.\d+\.\d+)$/i);
  if (mappedDotted) {
    return isPrivateOrLocalHost(mappedDotted[1]);
  }

  if (/^0\./.test(host)) return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  return false;
}

function normalizeUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:/i.test(s)) return null;
  const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(withProto);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (isPrivateOrLocalHost(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function decodeEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'");
}

function stripTags(str) {
  return decodeEntities(String(str || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function extractMetaContent(raw, attrName, attrValue) {
  const re1 = new RegExp(`<meta[^>]+${attrName}=["']${attrValue}["'][^>]+content=["']([^"']*)["']`, "i");
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+${attrName}=["']${attrValue}["']`, "i");
  const m = raw.match(re1) || raw.match(re2);
  return m ? decodeEntities(m[1]).replace(/\s+/g, " ").trim() : "";
}

function detectSignalsFromRaw(rawHtml, plainText = "") {
  const combined = `${rawHtml || ""}\n${plainText || ""}`.toLowerCase();
  const signals = [];
  const add = (label, pattern) => {
    if (pattern.test(combined)) signals.push(label);
  };
  add("whatsapp", /wa\.me\/|api\.whatsapp\.com|whatsapp/i);
  add("phone-call", /tel:|call us|helpline|request a call|call back|callback/i);
  add("book-demo", /book (?:a |free )?demo|free demo|live demo|demo class|trial class/i);
  add("counselling", /counsel(?:l)?ing|career guidance|speak to (?:an? )?(?:advisor|counsellor|expert)/i);
  add("enrollment", /enroll(?:ment)?|enrol|admission|apply now|register for batch/i);
  add("appointment", /book (?:an? )?appointment|consultation|opd|schedule visit/i);
  add("site-visit", /site visit|schedule (?:a )?visit|book (?:a )?visit|floor plan|brochure/i);
  add("test-drive", /test drive|book (?:a )?test drive|on-road price/i);
  add("quote", /get (?:a )?quote|request (?:a )?quote|rfq|proposal|discovery call/i);
  add("walk-in", /walk[\s-]?in|visit our (?:campus|centre|center|clinic|office|showroom)|our campus|branches/i);
  add("ai-interview", /ai interview|mock interview|interview prep/i);
  add("bulk-message", /bulk\s?message|sms campaign|whatsapp broadcast/i);
  return signals;
}

function extractText(html) {
  const raw = String(html || "");
  if (!raw.trim()) return "";

  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : "";
  const description = extractMetaContent(raw, "name", "description");
  const ogTitle = extractMetaContent(raw, "property", "og:title");
  const ogDescription = extractMetaContent(raw, "property", "og:description");

  const headings = [];
  const seenHeading = new Set();
  const headingRe = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let hm;
  while ((hm = headingRe.exec(raw)) !== null && headings.length < 20) {
    const h = stripTags(hm[1]);
    const key = h.toLowerCase();
    if (h && !seenHeading.has(key)) {
      seenHeading.add(key);
      headings.push(h);
    }
  }

  const body = decodeEntities(
    raw
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 6000);

  const signals = detectSignalsFromRaw(raw, body);

  return [
    title ? `Title: ${title}` : "",
    ogTitle && ogTitle !== title ? `OG Title: ${ogTitle}` : "",
    description ? `Description: ${description}` : "",
    ogDescription && ogDescription !== description ? `OG Description: ${ogDescription}` : "",
    headings.length ? `Headings: ${headings.join(" | ")}` : "",
    signals.length ? `Signals: ${signals.join(", ")}` : "",
    body ? `Content: ${body}` : "",
  ].filter(Boolean).join("\n");
}

const INDUSTRY_PLAYBOOKS = {
  education: {
    keywords: [
      "coaching", "institute", "institution", "academy", "training", "bootcamp", "tuition",
      "classes", "course", "courses", "curriculum", "syllabus", "mentorship", "mentor",
      "placement", "exam", "jee", "neet", "upsc", "ielts", "gmat", "cat", "coding",
      "full stack", "fullstack", "data science", "demo class", "free demo", "enroll",
      "enrollment", "admission", "admissions", "student", "students", "batch", "batches",
      "counsellor", "counseling", "counselling", "mock interview", "ai interview",
      "certification", "edtech", "learning", "school", "college", "university", "faculty",
    ],
    sources: ["WhatsApp", "Meta Ads", "Google Ads", "Website", "Call", "Walk-in", "Referral", "BulkMessage", "AI Interview", "Education Portal"],
    pipelineStages: ["New", "RNR", "Contacted", "Asked Time", "Not Interested", "Demo Booked", "Demo Scheduled", "Pre-Enrollment", "Enrolled", "Looking for job", "Irrelevant"],
    businessType: "b2c",
    defaultServices: "Career counselling, live demo classes, cohort training, mentorship, and placement preparation",
    defaultProducts: "Certification courses, exam prep batches, and career tracks",
    mustCapture: "Student name, current qualification, course interested in, preferred batch, demo date, parent/guardian phone",
    needsSummary: (name) => `${name} operates an education/coaching business converting prospective learners from enquiry and counselling through demo classes to enrollment. The CRM needs multi-channel lead capture, structured follow-up stages (including RNR and demo tracking), and enrollment/disqualification tracking.`,
  },
  clinic: {
    keywords: [
      "clinic", "hospital", "dental", "dentist", "doctor", "doctors", "medical", "healthcare",
      "diagnostic", "diagnostics", "pathology", "lab", "dermatology", "orthopaedic", "orthopedic",
      "gynaecology", "paediatrics", "pediatrics", "opd", "appointment", "consultation",
      "treatment", "patient", "patients", "wellness", "physiotherapy", "ayurveda", "surgery",
      "specialist", "practo",
    ],
    sources: ["Website", "Google", "WhatsApp", "Call", "Walk-in", "Meta Ads", "Practo", "Doctor Referral", "Patient Referral"],
    pipelineStages: ["New Enquiry", "RNR", "Contacted", "Appointment Booked", "Appointment Rescheduled", "Consultation Done", "Treatment Advised", "Treatment Started", "Not Interested", "Irrelevant"],
    businessType: "b2c",
    defaultServices: "Specialist consultations, diagnostics, and outpatient treatment plans",
    defaultProducts: "Health checkup packages and treatment plans",
    mustCapture: "Patient age, department/speciality, symptoms/concern, preferred appointment date, insurance type",
    needsSummary: (name) => `${name} operates a healthcare clinic/practice focused on turning patient enquiries into booked consultations and started treatments. The CRM needs appointment scheduling stages, doctor/patient referral tracking, and follow-up discipline for advised treatments.`,
  },
  nursing: {
    keywords: [
      "nursing", "home nursing", "home care", "homecare", "elderly care", "senior care",
      "icu at home", "attendant", "caretaker", "caregiver", "palliative", "post-surgery care",
      "bedridden", "patient care", "home health",
    ],
    sources: ["Hospital Referral", "Doctor Referral", "WhatsApp", "Call", "Google", "Website", "Meta Ads", "Walk-in", "Patient Referral"],
    pipelineStages: ["New Enquiry", "RNR", "Contacted", "Assessment Scheduled", "Assessment Done", "Care Plan Shared", "Admitted", "Not Interested", "Irrelevant"],
    businessType: "b2c",
    defaultServices: "Home nursing, ICU at home, elderly care, post-surgery care, and trained attendants",
    defaultProducts: "12-hour and 24-hour home care plans",
    mustCapture: "Patient age, medical condition, care type, shift (12h/24h), mobility, preferred start date, locality",
    needsSummary: (name) => `${name} provides home nursing and elderly care services requiring rapid family/hospital enquiry response and clinical assessment before admission. The CRM needs referral-heavy lead sources and assessment-to-admission pipeline tracking.`,
  },
  realEstate: {
    keywords: [
      "real estate", "realestate", "property", "properties", "apartment", "apartments",
      "flat", "flats", "villa", "villas", "plot", "plots", "bhk", "1 bhk", "2 bhk", "3 bhk",
      "builder", "builders", "developer", "rera", "site visit", "possession", "carpet area",
      "broker", "brokerage", "commercial space", "residential", "township", "housing",
      "99acres", "magicbricks",
    ],
    sources: ["99acres", "MagicBricks", "Housing.com", "Meta Ads", "Google Ads", "Website", "Call", "Walk-in", "Channel Partner", "Referral"],
    pipelineStages: ["New Lead", "RNR", "Contacted", "Asked Time", "Site Visit Scheduled", "Site Visit Done", "Negotiation", "Booked", "Not Interested", "Irrelevant"],
    businessType: "b2c",
    defaultServices: "Property advisory, guided site visits, and booking & home-loan assistance",
    defaultProducts: "Residential apartments, villas, plots, and commercial units",
    mustCapture: "Budget, property type, configuration (BHK), preferred location, purpose (self-use/investment), possession timeline",
    needsSummary: (name) => `${name} operates in real estate sales, converting property enquiries from portals and ad campaigns into scheduled site visits and unit bookings. The CRM needs portal/channel-partner source attribution and site-visit-centric pipeline stages.`,
  },
  agency: {
    keywords: [
      "agency", "software", "saas", "it services", "digital marketing", "seo", "ppc",
      "web development", "app development", "mobile app", "ui/ux", "branding", "consulting",
      "consultancy", "cloud", "devops", "automation", "erp", "b2b", "enterprise",
      "retainer", "proposal", "discovery call", "clutch", "linkedin",
    ],
    sources: ["Website", "LinkedIn", "Google Ads", "Meta Ads", "WhatsApp", "Call", "Clutch", "Referral", "Cold Outreach"],
    pipelineStages: ["New Lead", "RNR", "Contacted", "Discovery Call", "Requirement Qualified", "Proposal Sent", "Negotiation", "Won", "Not Interested", "Irrelevant"],
    businessType: "b2b",
    defaultServices: "Custom software development, digital marketing, consulting, and monthly retainers",
    defaultProducts: "Service packages and implementation retainers",
    mustCapture: "Company name, service needed, budget, decision timeline, website URL",
    needsSummary: (name) => `${name} is a B2B services/software agency whose sales cycle moves from inbound or outbound leads through discovery calls and requirement qualification to proposals and retainers. The CRM needs B2B acquisition channels and proposal/negotiation pipeline visibility.`,
  },
  retail: {
    keywords: [
      "shop", "store", "ecommerce", "e-commerce", "d2c", "retail", "catalog", "catalogue",
      "cart", "checkout", "add to cart", "buy now", "order", "shipping", "delivery",
      "apparel", "fashion", "jewellery", "jewelry", "electronics", "furniture", "cosmetics",
      "skincare", "sku",
    ],
    sources: ["Website", "Instagram", "Meta Ads", "Google Ads", "WhatsApp", "Call", "Marketplace", "Walk-in", "Referral"],
    pipelineStages: ["New Enquiry", "RNR", "Contacted", "Product Shortlisted", "Quote / Cart Shared", "Payment Pending", "Ordered", "Not Interested", "Irrelevant"],
    businessType: "both",
    defaultServices: "Product consultation, order assistance, and custom/bulk quoting",
    defaultProducts: "Retail catalog items and D2C bundles",
    mustCapture: "Product interested in, quantity, order value, delivery city, customer type",
    needsSummary: (name) => `${name} sells retail/D2C products where social, marketplace, and storefront enquiries convert through product shortlisting and cart/quote sharing to completed orders. The CRM needs social/marketplace source tracking and order-conversion stages.`,
  },
  automobile: {
    keywords: [
      "automobile", "car", "cars", "bike", "bikes", "motorcycle", "electric vehicle",
      "dealership", "dealer", "showroom", "test drive", "ex-showroom", "on-road",
      "exchange", "vehicle", "suv", "sedan", "hatchback", "cardekho",
    ],
    sources: ["Walk-in", "Website", "OEM Portal", "Meta Ads", "Google Ads", "WhatsApp", "Call", "CarDekho", "Referral"],
    pipelineStages: ["New Lead", "RNR", "Contacted", "Test Drive Scheduled", "Test Drive Done", "Quotation / Finance", "Booking Done", "Delivered", "Not Interested", "Irrelevant"],
    businessType: "b2c",
    defaultServices: "Vehicle consultation, test drives, trade-in evaluation, and auto finance",
    defaultProducts: "New and pre-owned vehicle models and accessories",
    mustCapture: "Model interested, variant/colour, budget, exchange vehicle, finance needed, test drive date",
    needsSummary: (name) => `${name} runs an automobile dealership where showroom walk-ins and portal/ad enquiries progress through test drives and finance quotations to vehicle delivery. The CRM needs OEM/portal source tracking and test-drive pipeline stages.`,
  },
  travel: {
    keywords: [
      "travel", "tour", "tours", "tourism", "holiday", "holidays", "vacation", "itinerary",
      "flight", "flights", "hotel", "hotels", "resort", "visa", "honeymoon", "packages",
      "trek", "cruise", "sightseeing", "destination", "travellers", "travelers",
    ],
    sources: ["Website", "Meta Ads", "Google Ads", "WhatsApp", "Instagram", "Call", "Walk-in", "Referral"],
    pipelineStages: ["New Enquiry", "RNR", "Contacted", "Requirement Gathered", "Itinerary Shared", "Quote Revised", "Advance Pending", "Booked", "Not Interested", "Irrelevant"],
    businessType: "b2c",
    defaultServices: "Custom trip planning, itinerary design, hotel/flight booking, and visa assistance",
    defaultProducts: "Domestic and international tour packages",
    mustCapture: "Destination, travel date, number of travellers, trip type, budget per person, visa required",
    needsSummary: (name) => `${name} offers travel and holiday packages requiring rapid itinerary sharing, quote revisions, and advance collection before booking confirmation. The CRM needs high-velocity messaging/social lead sources and itinerary-to-booking stages.`,
  },
  insurance: {
    keywords: [
      "insurance", "policy", "policies", "premium", "claim", "term life", "health insurance",
      "motor insurance", "mutual fund", "wealth", "loan", "loans", "mortgage", "investment",
      "financial", "advisor", "underwriting", "sum assured", "renewal",
    ],
    sources: ["Website", "Meta Ads", "Google Ads", "WhatsApp", "Call", "Aggregator Site", "Referral", "Existing Customer", "Walk-in"],
    pipelineStages: ["New Prospect", "RNR", "Contacted", "Needs Analysis", "Quote Shared", "Documents Pending", "Underwriting", "Issued", "Not Interested", "Irrelevant"],
    businessType: "both",
    defaultServices: "Financial needs analysis, policy comparison, and underwriting/claims support",
    defaultProducts: "Health, life, motor insurance plans and wealth/loan products",
    mustCapture: "Product/policy type, sum assured/amount, annual income, age, renewal date",
    needsSummary: (name) => `${name} advises clients on insurance and financial products, guiding prospects from needs analysis and quote comparison through document collection to policy issuance. The CRM needs referral/aggregator tracking and underwriting-aware pipeline stages.`,
  },
  manufacturing: {
    keywords: [
      "manufacturing", "manufacturer", "factory", "industrial", "distributor", "distribution",
      "wholesaler", "exporter", "export", "machinery", "equipment", "raw material", "moq",
      "oem", "gst", "indiamart", "tradeindia", "bulk order", "supply chain", "fabrication",
      "components",
    ],
    sources: ["IndiaMART", "TradeIndia", "Website", "Call", "Trade Show", "WhatsApp", "Referral", "Existing Customer", "Cold Outreach"],
    pipelineStages: ["New Enquiry", "RNR", "Contacted", "Technical Discussion", "Sample / Spec Shared", "Quotation Sent", "Negotiation", "PO Received", "Not Interested", "Irrelevant"],
    businessType: "b2b",
    defaultServices: "Custom manufacturing, OEM supply, sample prototyping, and bulk distribution",
    defaultProducts: "Industrial components, machinery, and wholesale product lines",
    mustCapture: "Company name, GST number, product/part, quantity, order value, customer type, required by date",
    needsSummary: (name) => `${name} operates in B2B manufacturing/distribution, converting trade portal and outbound enquiries through technical specs, sampling, and quotations into purchase orders. The CRM needs B2B marketplace sources and RFQ-to-PO pipeline stages.`,
  },
  other: {
    keywords: [],
    sources: ["Website", "WhatsApp", "Meta Ads", "Google Ads", "Call", "Walk-in", "Referral"],
    pipelineStages: ["New Lead", "RNR", "Contacted", "Asked Time", "Requirement Qualified", "Proposal / Quote Shared", "Negotiation", "Won", "Not Interested", "Irrelevant"],
    businessType: "both",
    defaultServices: "Customer consultation, service delivery, and tailored quotes",
    defaultProducts: "Core service packages and offerings",
    mustCapture: "Service/product interested in, requirement summary, budget, timeline, city/location",
    needsSummary: (name) => `${name} captures multi-channel inbound and referral enquiries that move through initial contact, qualification, and proposal/quote sharing to conversion. The CRM needs concrete acquisition channels and clear follow-up and outcome stages.`,
  },
};

function dedupCaseInsensitive(items, maxLen = 40, cap = 20) {
  const out = [];
  const seen = new Set();
  for (const raw of items || []) {
    const val = String(raw || "").replace(/\s+/g, " ").trim().slice(0, maxLen).trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= cap) break;
  }
  return out;
}

function isGenericNavSource(value) {
  const s = String(value || "").replace(/\s+/g, " ").trim();
  if (!s || s.length > 40) return true;
  const lower = s.toLowerCase();
  if (GENERIC_NAV_WORDS.has(lower)) return true;
  if (/^(https?:\/\/|mailto:|tel:)/i.test(lower)) return true;
  if (/[|<>]/.test(s)) return true;
  return false;
}

function classifyIndustry(corpus, preferredIndustry = "") {
  const lower = String(corpus || "").toLowerCase();
  const scores = {};
  for (const key of INDUSTRY_KEYS) {
    if (key === "other") continue;
    const kwList = INDUSTRY_PLAYBOOKS[key]?.keywords || [];
    let score = 0;
    for (const kw of kwList) {
      if (!kw) continue;
      if (lower.includes(kw)) {
        score += kw.includes(" ") ? 3 : 1;
      }
    }
    if (preferredIndustry && preferredIndustry === key) {
      score += 4;
    }
    scores[key] = score;
  }

  let bestKey = "other";
  let bestScore = 0;
  for (const [key, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestKey = key;
    }
  }
  if (bestScore === 0 && preferredIndustry && VALID_INDUSTRIES.has(preferredIndustry)) {
    return preferredIndustry;
  }
  return bestKey;
}

function enrichSourcesFromSignals(baseSources, corpus, industryKey) {
  const lower = String(corpus || "").toLowerCase();
  const candidates = [...baseSources];
  const pushIf = (cond, label) => {
    if (cond) candidates.push(label);
  };
  pushIf(/wa\.me\/|whatsapp/i.test(lower), "WhatsApp");
  pushIf(/tel:|call us|helpline|phone-call/i.test(lower), "Call");
  pushIf(/walk[\s-]?in|campus|showroom|clinic|centre|center|branches/i.test(lower), "Walk-in");
  pushIf(/meta ads|facebook|instagram/i.test(lower), "Meta Ads");
  pushIf(/google ads|adwords/i.test(lower), "Google Ads");
  pushIf(/referral|refer a friend/i.test(lower), "Referral");
  if (industryKey === "education") {
    pushIf(/ai interview|mock interview/i.test(lower), "AI Interview");
    pushIf(/bulk\s?message|sms campaign/i.test(lower), "BulkMessage");
  }
  return dedupCaseInsensitive(candidates.filter((s) => !isGenericNavSource(s)), 40, 12);
}

function extractTitleSnippet(text) {
  const lines = String(text || "").split(/\r?\n/);
  const get = (prefix) => {
    const line = lines.find((l) => l.startsWith(prefix));
    return line ? line.slice(prefix.length).trim() : "";
  };
  return {
    title: get("Title:") || get("OG Title:"),
    description: get("Description:") || get("OG Description:"),
    headings: get("Headings:"),
  };
}

function inferHeuristicSuggestions(extractedText = "", options = {}) {
  const opts = typeof options === "string" ? { companyName: options } : (options || {});
  const contextBits = [
    opts.companyName,
    opts.industry,
    opts.services,
    opts.products,
    opts.aboutCompany,
    opts.offering,
  ].map((v) => String(v || "").trim()).filter(Boolean);

  const corpus = [extractedText, ...contextBits].filter(Boolean).join("\n");
  const preferredIndustry = VALID_INDUSTRIES.has(String(opts.industry || "").trim())
    ? String(opts.industry).trim()
    : "";

  const industry = classifyIndustry(corpus, preferredIndustry);
  const playbook = INDUSTRY_PLAYBOOKS[industry] || INDUSTRY_PLAYBOOKS.other;

  const meta = extractTitleSnippet(extractedText);
  const displayName = String(opts.companyName || "").trim() || meta.title.split(/[|\-–—]/)[0].trim() || "This business";

  const sources = enrichSourcesFromSignals(playbook.sources, corpus, industry);
  const pipelineStages = dedupCaseInsensitive(playbook.pipelineStages, 40, 20);
  const pipelines = pipelineStages.join(" → ");
  const businessType = VALID_BUSINESS_TYPES.has(opts.businessType) ? opts.businessType : playbook.businessType;

  const services = String(opts.services || "").trim() || playbook.defaultServices;
  const products = String(opts.products || "").trim() || playbook.defaultProducts;
  const aboutCompany = String(opts.aboutCompany || "").trim()
    || meta.description
    || (meta.headings ? `${displayName}: ${meta.headings.split(" | ").slice(0, 3).join(", ")}` : "")
    || `${displayName} (${industry === "other" ? "services & sales" : industry})`;
  const businessNeeds = playbook.needsSummary(displayName);
  const mustCapture = playbook.mustCapture;

  return {
    sources,
    pipelineStages,
    pipelines,
    businessNeeds,
    industry,
    services,
    products,
    aboutCompany: aboutCompany.slice(0, 500),
    businessType,
    mustCapture,
  };
}

function splitPipelineString(raw) {
  return String(raw || "")
    .split(/\s*(?:→|->|=>|\r?\n|,)\s*/)
    .map((s) => s.replace(/^\s*\d+\s*[.)\-:]\s*/, "").replace(/^[-•*]\s*/, "").trim())
    .filter(Boolean);
}

function sanitizeSuggestions(result, fallback, extractedText = "") {
  const fb = fallback || inferHeuristicSuggestions(extractedText);
  if (!result || typeof result !== "object") return fb;

  const rawIndustry = String(result.industry || "").trim();
  const industry = VALID_INDUSTRIES.has(rawIndustry) ? rawIndustry : fb.industry;
  const domainFallback = INDUSTRY_PLAYBOOKS[industry] || INDUSTRY_PLAYBOOKS[fb.industry] || INDUSTRY_PLAYBOOKS.other;

  const rawSources = Array.isArray(result.sources)
    ? result.sources
    : (typeof result.sources === "string" ? result.sources.split(/\s*,\s*/) : []);
  let sources = dedupCaseInsensitive(
    rawSources.filter((s) => !isGenericNavSource(s)),
    40,
    12
  );
  if (sources.length < 3) {
    const supplement = enrichSourcesFromSignals(domainFallback.sources, extractedText, industry);
    sources = dedupCaseInsensitive([...sources, ...supplement], 40, 12);
  }

  let rawStages = [];
  if (Array.isArray(result.pipelineStages) && result.pipelineStages.length) {
    rawStages = result.pipelineStages.map((s) => String(s || "").replace(/^\s*\d+\s*[.)\-:]\s*/, "").replace(/^[-•*]\s*/, "").trim());
  } else if (typeof result.pipelines === "string" && result.pipelines.trim()) {
    rawStages = splitPipelineString(result.pipelines);
  }
  let pipelineStages = dedupCaseInsensitive(rawStages, 40, 14);
  if (pipelineStages.length < 5) {
    pipelineStages = dedupCaseInsensitive(
      [...pipelineStages, ...domainFallback.pipelineStages],
      40,
      14
    );
  }

  const businessType = VALID_BUSINESS_TYPES.has(result.businessType) ? result.businessType : fb.businessType;
  const businessNeeds = String(result.businessNeeds || "").trim() || fb.businessNeeds;
  const services = String(result.services || "").trim() || fb.services;
  const products = String(result.products || "").trim() || fb.products;
  const aboutCompany = String(result.aboutCompany || "").trim() || fb.aboutCompany;
  const mustCapture = String(result.mustCapture || "").trim() || fb.mustCapture;

  return {
    sources,
    pipelineStages,
    pipelines: pipelineStages.join(" → "),
    businessNeeds,
    industry,
    services,
    products,
    aboutCompany,
    businessType,
    mustCapture,
  };
}

function normalizeOptions(companyNameOrOptions) {
  if (typeof companyNameOrOptions === "string") {
    return { companyName: companyNameOrOptions };
  }
  if (companyNameOrOptions && typeof companyNameOrOptions === "object") {
    return companyNameOrOptions;
  }
  return {};
}

function hasUsableContext(opts) {
  return Boolean(
    String(opts.companyName || "").trim()
    || String(opts.industry || "").trim()
    || String(opts.services || "").trim()
    || String(opts.products || "").trim()
    || String(opts.aboutCompany || "").trim()
    || String(opts.offering || "").trim()
    || String(opts.html || "").trim()
    || String(opts.text || "").trim()
  );
}

async function analyzeWebsite(url, companyNameOrOptions = "") {
  const opts = normalizeOptions(companyNameOrOptions);
  const rawUrl = String(url || "").trim();

  let target = null;
  if (rawUrl) {
    target = normalizeUrl(rawUrl);
    if (!target) return null; // SSRF & malformed URL precedence: immediately return null without heuristic fallback
  } else if (!hasUsableContext(opts)) {
    return null;
  }

  let extractedText = "";
  if (String(opts.html || "").trim()) {
    extractedText = extractText(opts.html);
  } else if (String(opts.text || "").trim()) {
    extractedText = String(opts.text).trim().slice(0, 6000);
  } else if (target) {
    let html = "";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(target, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
        },
      });
      if (res.url && !normalizeUrl(res.url)) return null; // SSRF redirect protection
      if (res.ok) {
        const ct = res.headers.get("content-type") || "";
        if (ct.includes("text/html") || ct.includes("application/xhtml")) {
          html = await res.text();
        }
      }
    } catch {
      html = "";
    } finally {
      clearTimeout(timer);
    }
    extractedText = extractText(html);
  }

  if (!extractedText && !hasUsableContext(opts)) {
    return null;
  }

  const heuristic = inferHeuristicSuggestions(extractedText, opts);
  if (!ai.isConfigured()) {
    return heuristic;
  }

  const companyLines = [
    `Company: ${String(opts.companyName || "").trim() || "Unknown"}`,
    target ? `URL: ${target}` : "",
    opts.industry ? `Declared Industry: ${String(opts.industry).trim()}` : "",
    opts.businessType ? `Declared Business Type: ${String(opts.businessType).trim()}` : "",
    opts.services ? `Declared Services: ${String(opts.services).trim()}` : "",
    opts.products ? `Declared Products: ${String(opts.products).trim()}` : "",
    opts.aboutCompany ? `About Company: ${String(opts.aboutCompany).trim()}` : "",
    opts.offering ? `Offering: ${String(opts.offering).trim()}` : "",
  ].filter(Boolean).join("\n");

  try {
    const result = await ai.chatJson([
      {
        role: "system",
        content: `You analyze a business website and company context to infer CRM business needs and pre-fill onboarding configuration. Return valid JSON only with these exact keys:
- businessNeeds (string): 1-3 crisp sentences summarizing the business model, target audience, and what CRM workflow/follow-up capabilities they need.
- industry (string): best matching key from [${INDUSTRY_KEYS.join(", ")}].
- sources (string[]): 6-12 concrete CRM lead acquisition channels tailored to this business (e.g. "WhatsApp", "Meta Ads", "Google Ads", "Website", "Call", "Walk-in", "Referral", "BulkMessage", "AI Interview", or industry portals like "Education Portal", "Practo", "99acres", "MagicBricks", "LinkedIn", "IndiaMART"). STRICTLY FORBIDDEN: webpage navigation or content words like "Home", "About Us", "Courses", "Services", "Blog", "Contact", "FAQ", "Privacy Policy", "Login", "Submit".
- pipelineStages (string[]): 7-12 concrete, chronological CRM pipeline stages tailored to this business's sales/conversion workflow from initial lead capture and follow-up/RNR through qualification, demo/consultation/site-visit/proposal, pre-close/enrollment/booking, won, lost, and irrelevant/junk. As an example of granularity ONLY (do not force coaching stages onto non-coaching businesses), a coaching institute uses stages like ["New", "RNR", "Contacted", "Asked Time", "Not Interested", "Demo Booked", "Demo Scheduled", "Pre-Enrollment", "Enrolled", "Looking for job", "Irrelevant"].
- pipelines (string): the pipelineStages joined with " → ".
- services (string): concise summary of services offered.
- products (string): concise summary of products/courses/packages offered.
- aboutCompany (string): concise 1-2 sentence company overview.
- businessType ("b2c" | "b2b" | "both").
- mustCapture (string): key enquiry fields to capture for each lead.`,
      },
      {
        role: "user",
        content: `${companyLines}\n\n${extractedText || "No webpage HTML extracted; infer from the company context above."}`,
      },
    ], { temperature: 0.3, maxTokens: 1300 });

    if (!result || typeof result !== "object") return heuristic;
    return sanitizeSuggestions(result, heuristic, extractedText);
  } catch {
    return heuristic;
  }
}

module.exports = {
  analyzeWebsite,
  extractText,
  sanitizeSuggestions,
  inferHeuristicSuggestions,
  normalizeUrl,
  isPrivateOrLocalHost,
};
