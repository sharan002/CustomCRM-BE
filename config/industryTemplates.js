// Industry starting points for the onboarding questions (routes/aiCustomize.js → services/aiCustomize.js).
//
// Each template is a settings patch in the same shape `services/settings.sanitizePatch()` accepts: wording, pipeline,
// lead fields, lists AND industry modules (e.g. Nursing → Patients, Care visits, Nursing staff — a clinical CRM;
// Real estate → Properties, Site visits). A new workspace gets one of these instantly — with no AI at all — and the AI
// then tailors it to the customer's own answers. Edit freely: every value goes through sanitizePatch before it is saved.

const C = { blue: "#3b82f6", cyan: "#06b6d4", violet: "#8b5cf6", amber: "#f59e0b", orange: "#f97316", green: "#10b981", red: "#ef4444", slate: "#94a3b8", pink: "#ec4899", teal: "#14b8a6" };

// stage helper: [label, type, colour, metaEvent]
const st = (rows) => rows.map(([label, type, color, metaEvent = ""]) => ({ label, type, color, metaEvent, notify: false }));
// field helper
const f = (label, type, extra = {}) => ({ label, type, options: [], required: false, showInList: false, filterable: true, section: "", helpText: "", ...extra });

// custom module helper: key, plural label, singular, icon (config/navigation.js MODULE_ICONS), fields
const mod = (key, label, singular, icon, fields, extra = {}) => ({ key, label, singular, icon, description: "", roles: ["admin", "user"], fields, ...extra });

const ENDINGS = (won = "Won") => [[won, "won", C.green, "Purchase"], ["Lost", "lost", C.red], ["Irrelevant", "junk", C.slate]];

const TEMPLATES = {
  nursing: {
    label: "Healthcare – nursing / home care",
    description: "Home nursing, elderly care, ICU at home, attendants, physiotherapy",
    patch: {
      brand: { industry: "home nursing & elderly care" },
      labels: { lead: "Patient enquiry", leads: "Patient enquiries", product: "Care service", purchased: "Admitted", rep: "Care coordinator" },
      stages: st([
        ["New enquiry", "open", C.blue], ["Contacted", "open", C.cyan], ["Assessment scheduled", "open", C.violet, "Schedule"],
        ["Assessment done", "open", C.amber], ["Care plan & quote shared", "open", C.orange],
        ...ENDINGS("Admitted"),
      ]),
      customFields: [
        f("Patient name", "text", { showInList: true, section: "Patient" }),
        f("Patient age", "number", { section: "Patient" }),
        f("Relationship to patient", "select", { options: ["Self", "Son / daughter", "Spouse", "Parent", "Relative", "Hospital / doctor"], section: "Patient" }),
        f("Medical condition", "textarea", { section: "Patient", helpText: "Diagnosis or reason care is needed" }),
        f("Care type", "select", { options: ["Home nursing", "ICU at home", "Elderly care", "Post-surgery care", "Attendant / caretaker", "Physiotherapy"], showInList: true, section: "Care" }),
        f("Shift", "select", { options: ["12 h day", "12 h night", "24 h"], section: "Care" }),
        f("Mobility", "select", { options: ["Independent", "Needs support", "Bedridden"], section: "Care" }),
        f("Preferred start date", "date", { section: "Care" }),
        f("Area / locality", "text", { showInList: true, section: "Care" }),
      ],
      sources: ["Hospital referral", "Doctor referral", "Google", "Website", "WhatsApp", "Meta Ads", "Walk-in", "Existing patient referral", "Other"],
      products: ["Home nursing", "ICU at home", "Elderly care", "Post-surgery care", "Attendant / caretaker", "Physiotherapy"],
      lostReasons: ["Price too high", "Chose another agency", "Patient admitted to hospital", "Family arranged care", "Patient passed away", "No response"],
      modules: [
        mod("patients", "Patients", "Patient", "User", [
          f("Patient name", "text", { required: true, showInList: true, section: "Patient" }),
          f("Age", "number", { showInList: true, section: "Patient" }),
          f("Gender", "select", { options: ["Female", "Male", "Other"], section: "Patient" }),
          f("Family contact phone", "phone", { showInList: true, section: "Patient" }),
          f("Address", "textarea", { section: "Patient" }),
          f("Diagnosis / condition", "textarea", { section: "Clinical" }),
          f("Allergies", "text", { section: "Clinical" }),
          f("Current medication", "textarea", { section: "Clinical" }),
          f("Treating doctor", "text", { section: "Clinical" }),
          f("Care type", "select", { options: ["Home nursing", "ICU at home", "Elderly care", "Post-surgery care", "Attendant / caretaker", "Physiotherapy"], showInList: true, section: "Care" }),
          f("Assigned nurse", "text", { showInList: true, section: "Care" }),
          f("Care start date", "date", { section: "Care" }),
          f("Status", "select", { options: ["Active", "On hold", "Discharged"], required: true, showInList: true, section: "Care" }),
        ], { description: "Patients under care: clinical details, care type and the assigned nurse" }),
        mod("care-visits", "Care visits", "Care visit", "CalendarCheck", [
          f("Patient name", "text", { required: true, showInList: true }),
          f("Visit date", "date", { required: true, showInList: true }),
          f("Nurse", "text", { showInList: true }),
          f("Blood pressure", "text", { section: "Vitals", helpText: "e.g. 120/80" }),
          f("Pulse (bpm)", "number", { section: "Vitals" }),
          f("Temperature (°F)", "number", { section: "Vitals" }),
          f("SpO2 (%)", "number", { section: "Vitals" }),
          f("Blood sugar (mg/dL)", "number", { section: "Vitals" }),
          f("Care given / notes", "textarea", { section: "Notes" }),
          f("Escalate to doctor", "checkbox", { showInList: true, section: "Notes" }),
        ], { description: "Daily visit log with vitals and notes" }),
        mod("nursing-staff", "Nursing staff", "Staff member", "UserCheck", [
          f("Name", "text", { required: true, showInList: true }),
          f("Phone", "phone", { showInList: true }),
          f("Qualification", "select", { options: ["GNM", "ANM", "B.Sc Nursing", "Attendant / caretaker", "Physiotherapist"], showInList: true }),
          f("Areas covered", "text"),
          f("Available", "checkbox", { showInList: true }),
          f("Joined on", "date"),
        ], { roles: ["admin"], description: "Nurses and attendants you can assign" }),
      ],
    },
  },
  clinic: {
    label: "Healthcare – clinic / hospital / diagnostics",
    description: "Clinics, hospitals, dental, diagnostics, wellness centres",
    patch: {
      brand: { industry: "healthcare clinic" },
      labels: { lead: "Patient enquiry", leads: "Patient enquiries", product: "Treatment / service", purchased: "Patients", rep: "Patient coordinator" },
      stages: st([
        ["New enquiry", "open", C.blue], ["Contacted", "open", C.cyan], ["Appointment booked", "open", C.violet, "Schedule"],
        ["Consultation done", "open", C.amber], ["Treatment advised", "open", C.orange],
        ...ENDINGS("Treatment started"),
      ]),
      customFields: [
        f("Patient age", "number", { section: "Patient" }),
        f("Gender", "select", { options: ["Female", "Male", "Other"], section: "Patient" }),
        f("Department / speciality", "select", { options: ["General medicine", "Dental", "Orthopaedics", "Gynaecology", "Paediatrics", "Dermatology", "Diagnostics"], showInList: true, section: "Visit" }),
        f("Symptoms / concern", "textarea", { section: "Visit" }),
        f("Appointment date", "date", { showInList: true, section: "Visit" }),
        f("Insurance", "select", { options: ["None", "Cashless", "Reimbursement"], section: "Billing" }),
      ],
      sources: ["Google", "Practo / listing site", "Website", "Doctor referral", "WhatsApp", "Meta Ads", "Walk-in", "Patient referral", "Other"],
      products: [],
      lostReasons: ["Price too high", "Went to another clinic", "Distance", "No response", "Issue resolved"],
      modules: [
        mod("patients", "Patients", "Patient", "User", [
          f("Patient name", "text", { required: true, showInList: true }),
          f("Phone", "phone", { showInList: true }),
          f("Age", "number", { showInList: true }),
          f("Gender", "select", { options: ["Female", "Male", "Other"] }),
          f("Blood group", "select", { options: ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"] }),
          f("Allergies", "text", { section: "Clinical" }),
          f("Medical history", "textarea", { section: "Clinical" }),
        ], { description: "Registered patients" }),
        mod("appointments", "Appointments", "Appointment", "CalendarCheck", [
          f("Patient name", "text", { required: true, showInList: true }),
          f("Phone", "phone"),
          f("Doctor", "text", { showInList: true }),
          f("Department", "select", { options: ["General medicine", "Dental", "Orthopaedics", "Gynaecology", "Paediatrics", "Dermatology", "Diagnostics"] }),
          f("Date", "date", { required: true, showInList: true }),
          f("Time", "text", { helpText: "e.g. 10:30" }),
          f("Status", "select", { options: ["Booked", "Checked in", "Completed", "No-show", "Cancelled"], required: true, showInList: true }),
          f("Notes", "textarea"),
        ], { description: "Appointment book" }),
      ],
    },
  },
  realEstate: {
    label: "Real estate",
    description: "Builders, brokers, channel partners, rentals",
    patch: {
      brand: { industry: "real estate" },
      labels: { lead: "Lead", leads: "Leads", product: "Project / property", purchased: "Bookings", rep: "Sales advisor" },
      stages: st([
        ["New", "open", C.blue], ["Contacted", "open", C.cyan], ["Site visit scheduled", "open", C.violet, "Schedule"],
        ["Site visit done", "open", C.amber], ["Negotiation", "open", C.orange],
        ...ENDINGS("Booked"),
      ]),
      customFields: [
        f("Budget", "currency", { showInList: true, section: "Requirement" }),
        f("Property type", "select", { options: ["Apartment", "Villa", "Plot", "Commercial", "Rental"], showInList: true, section: "Requirement" }),
        f("Configuration", "select", { options: ["1 BHK", "2 BHK", "3 BHK", "4+ BHK"], section: "Requirement" }),
        f("Preferred location", "text", { section: "Requirement" }),
        f("Purpose", "select", { options: ["Self use", "Investment"], section: "Requirement" }),
        f("Possession timeline", "select", { options: ["Ready to move", "Within 1 year", "1–3 years", "Flexible"], section: "Requirement" }),
        f("Home loan needed", "checkbox", { section: "Finance" }),
        f("Site visit date", "date", { section: "Visit" }),
      ],
      sources: ["99acres", "MagicBricks", "Housing.com", "Meta Ads", "Google Ads", "Website", "Channel partner", "Walk-in", "Referral", "Other"],
      products: [],
      lostReasons: ["Budget mismatch", "Location not suitable", "Bought elsewhere", "Loan not approved", "Postponed", "No response"],
      modules: [
        mod("properties", "Properties", "Property", "MapPin", [
          f("Project / property name", "text", { required: true, showInList: true }),
          f("Property type", "select", { options: ["Apartment", "Villa", "Plot", "Commercial", "Rental"], showInList: true }),
          f("Configuration", "select", { options: ["1 BHK", "2 BHK", "3 BHK", "4+ BHK", "N/A"] }),
          f("Location", "text", { showInList: true }),
          f("Price", "currency", { showInList: true }),
          f("Area (sq. ft)", "number"),
          f("Status", "select", { options: ["Available", "On hold", "Booked", "Sold"], required: true, showInList: true }),
          f("Listing / brochure link", "url"),
        ], { description: "Inventory of projects, units and listings" }),
        mod("site-visits", "Site visits", "Site visit", "CalendarCheck", [
          f("Visitor name", "text", { required: true, showInList: true }),
          f("Phone", "phone"),
          f("Property", "text", { showInList: true }),
          f("Visit date", "date", { required: true, showInList: true }),
          f("Sales advisor", "text"),
          f("Outcome", "select", { options: ["Scheduled", "Visited – interested", "Visited – not interested", "Rescheduled", "No-show"], showInList: true }),
          f("Feedback", "textarea"),
        ], { description: "Scheduled and completed site visits" }),
      ],
    },
  },
  education: {
    label: "Education / coaching",
    description: "Schools, colleges, coaching institutes, online courses",
    patch: {
      brand: { industry: "education & coaching" },
      labels: { lead: "Student enquiry", leads: "Student enquiries", product: "Course", purchased: "Enrolled", rep: "Counsellor" },
      stages: st([
        ["New enquiry", "open", C.blue], ["Counselling call", "open", C.cyan], ["Demo / campus visit", "open", C.violet, "Schedule"],
        ["Fee discussion", "open", C.amber], ["Application submitted", "open", C.orange, "SubmitApplication"],
        ...ENDINGS("Enrolled"),
      ]),
      customFields: [
        f("Student name", "text", { showInList: true, section: "Student" }),
        f("Current class / qualification", "text", { section: "Student" }),
        f("Course interested in", "text", { showInList: true, section: "Course" }),
        f("Preferred batch", "select", { options: ["Weekday morning", "Weekday evening", "Weekend", "Online"], section: "Course" }),
        f("Parent / guardian phone", "phone", { section: "Student" }),
        f("Demo date", "date", { section: "Course" }),
      ],
      sources: ["Website", "Google Ads", "Meta Ads", "Education portal", "WhatsApp", "Walk-in", "School / college tie-up", "Referral", "Other"],
      products: [],
      lostReasons: ["Fees too high", "Joined another institute", "Timing not suitable", "Not eligible", "No response"],
      modules: [
        mod("students", "Students", "Student", "User", [
          f("Student name", "text", { required: true, showInList: true }),
          f("Phone", "phone"),
          f("Course", "text", { showInList: true }),
          f("Batch", "text", { showInList: true }),
          f("Enrolment date", "date"),
          f("Fee status", "select", { options: ["Paid", "Partly paid", "Due"], showInList: true }),
        ], { description: "Enrolled students" }),
        mod("batches", "Batches", "Batch", "Presentation", [
          f("Batch name", "text", { required: true, showInList: true }),
          f("Course", "text", { showInList: true }),
          f("Start date", "date", { showInList: true }),
          f("Timing", "text"),
          f("Trainer", "text"),
          f("Seats", "number"),
        ]),
      ],
    },
  },
  insurance: {
    label: "Insurance & financial services",
    description: "Insurance, loans, mutual funds, wealth advisory",
    patch: {
      brand: { industry: "insurance & financial services" },
      labels: { lead: "Prospect", leads: "Prospects", product: "Plan / policy", purchased: "Policies issued", rep: "Advisor" },
      stages: st([
        ["New", "open", C.blue], ["Contacted", "open", C.cyan], ["Needs analysis", "open", C.violet],
        ["Quote shared", "open", C.amber], ["Documents pending", "open", C.orange],
        ...ENDINGS("Issued"),
      ]),
      customFields: [
        f("Product type", "select", { options: ["Health insurance", "Life insurance", "Motor insurance", "Loan", "Investment"], showInList: true }),
        f("Sum assured / amount", "currency"),
        f("Annual income", "currency"),
        f("Age", "number"),
        f("Renewal date", "date", { showInList: true }),
      ],
      sources: ["Website", "Meta Ads", "Google Ads", "Aggregator site", "Referral", "Existing customer", "Walk-in", "Other"],
      products: [],
      lostReasons: ["Premium too high", "Bought from another company", "Medical rejection", "Postponed", "No response"],
      modules: [
        mod("policies", "Policies", "Policy", "ShieldCheck", [
          f("Policy number", "text", { required: true, showInList: true }),
          f("Policy holder", "text", { required: true, showInList: true }),
          f("Product", "select", { options: ["Health insurance", "Life insurance", "Motor insurance", "Loan", "Investment"], showInList: true }),
          f("Premium", "currency"),
          f("Start date", "date"),
          f("Renewal date", "date", { showInList: true }),
          f("Status", "select", { options: ["Active", "Lapsed", "Cancelled"], showInList: true }),
        ], { description: "Issued policies and renewals" }),
      ],
    },
  },
  automobile: {
    label: "Automobile dealership",
    description: "Car, bike and commercial-vehicle sales, service",
    patch: {
      brand: { industry: "automobile dealership" },
      labels: { lead: "Lead", leads: "Leads", product: "Model", purchased: "Deliveries", rep: "Sales consultant" },
      stages: st([
        ["New", "open", C.blue], ["Contacted", "open", C.cyan], ["Test drive scheduled", "open", C.violet, "Schedule"],
        ["Test drive done", "open", C.amber], ["Quotation / finance", "open", C.orange],
        ...ENDINGS("Delivered"),
      ]),
      customFields: [
        f("Model interested", "text", { showInList: true }),
        f("Variant / colour", "text"),
        f("Budget", "currency"),
        f("Exchange vehicle", "checkbox"),
        f("Finance needed", "checkbox"),
        f("Test drive date", "date"),
        f("Expected purchase", "select", { options: ["This week", "This month", "1–3 months", "Just exploring"] }),
      ],
      sources: ["Walk-in", "Website", "OEM portal", "Meta Ads", "Google Ads", "CarDekho / listing site", "Referral", "Other"],
      products: [],
      lostReasons: ["Bought another brand", "Price / discount", "Finance rejected", "Postponed", "No response"],
      modules: [
        mod("test-drives", "Test drives", "Test drive", "CalendarCheck", [
          f("Customer name", "text", { required: true, showInList: true }),
          f("Phone", "phone"),
          f("Model", "text", { showInList: true }),
          f("Date", "date", { required: true, showInList: true }),
          f("Outcome", "select", { options: ["Scheduled", "Done – interested", "Done – not interested", "No-show"], showInList: true }),
        ]),
        mod("vehicles", "Vehicle stock", "Vehicle", "Grid", [
          f("Model", "text", { required: true, showInList: true }),
          f("Variant", "text", { showInList: true }),
          f("Colour", "text"),
          f("VIN / chassis no.", "text"),
          f("Price", "currency", { showInList: true }),
          f("Status", "select", { options: ["In stock", "Allocated", "Delivered"], showInList: true }),
        ], { roles: ["admin"] }),
      ],
    },
  },
  travel: {
    label: "Travel & tourism",
    description: "Tour packages, ticketing, visas, holidays",
    patch: {
      brand: { industry: "travel & tourism" },
      labels: { lead: "Enquiry", leads: "Enquiries", product: "Package", purchased: "Bookings", rep: "Travel consultant" },
      stages: st([
        ["New enquiry", "open", C.blue], ["Contacted", "open", C.cyan], ["Itinerary shared", "open", C.violet],
        ["Quote revised", "open", C.amber], ["Advance pending", "open", C.orange],
        ...ENDINGS("Booked"),
      ]),
      customFields: [
        f("Destination", "text", { showInList: true }),
        f("Travel date", "date", { showInList: true }),
        f("Number of travellers", "number"),
        f("Trip type", "select", { options: ["Family", "Honeymoon", "Group", "Corporate", "Solo"] }),
        f("Budget per person", "currency"),
        f("Visa required", "checkbox"),
      ],
      sources: ["Website", "Meta Ads", "Google Ads", "WhatsApp", "Instagram", "Referral", "Walk-in", "Other"],
      products: [],
      lostReasons: ["Price too high", "Booked elsewhere", "Trip cancelled", "Dates changed", "No response"],
      modules: [
        mod("trips", "Trips", "Trip", "MapPin", [
          f("Customer name", "text", { required: true, showInList: true }),
          f("Destination", "text", { showInList: true }),
          f("Start date", "date", { showInList: true }),
          f("End date", "date"),
          f("Travellers", "number"),
          f("Package value", "currency"),
          f("Status", "select", { options: ["Confirmed", "Documents pending", "Travelling", "Completed", "Cancelled"], showInList: true }),
        ], { description: "Confirmed bookings and their status" }),
      ],
    },
  },
  retail: {
    label: "Retail / e-commerce",
    description: "Stores, online shops, D2C brands",
    patch: {
      brand: { industry: "retail & e-commerce" },
      labels: { lead: "Customer enquiry", leads: "Customer enquiries", product: "Product", purchased: "Orders", rep: "Sales executive" },
      stages: st([
        ["New", "open", C.blue], ["Contacted", "open", C.cyan], ["Interested", "open", C.violet, "Lead"],
        ["Quote / cart shared", "open", C.amber],
        ...ENDINGS("Ordered"),
      ]),
      customFields: [
        f("Product interested", "text", { showInList: true }),
        f("Quantity", "number"),
        f("Order value", "currency"),
        f("Delivery city", "text"),
        f("Customer type", "select", { options: ["Retail", "Wholesale", "Repeat customer"] }),
      ],
      sources: ["Website", "Instagram", "Meta Ads", "Google Ads", "WhatsApp", "Marketplace", "Walk-in", "Referral", "Other"],
      products: [],
      lostReasons: ["Price too high", "Out of stock", "Bought elsewhere", "Delivery not possible", "No response"],
      modules: [
        mod("orders", "Orders", "Order", "ShoppingBag", [
          f("Order number", "text", { required: true, showInList: true }),
          f("Customer name", "text", { showInList: true }),
          f("Items", "textarea"),
          f("Order value", "currency", { showInList: true }),
          f("Order date", "date", { showInList: true }),
          f("Status", "select", { options: ["New", "Packed", "Shipped", "Delivered", "Returned", "Cancelled"], showInList: true }),
        ]),
      ],
    },
  },
  agency: {
    label: "IT services / digital agency",
    description: "Software, marketing agencies, consulting, freelancers",
    patch: {
      brand: { industry: "IT services & digital agency" },
      labels: { lead: "Lead", leads: "Leads", product: "Service", purchased: "Clients", rep: "Account manager" },
      stages: st([
        ["New", "open", C.blue], ["Discovery call", "open", C.cyan], ["Requirement understood", "open", C.violet, "Lead"],
        ["Proposal sent", "open", C.amber], ["Negotiation", "open", C.orange],
        ...ENDINGS("Won"),
      ]),
      customFields: [
        f("Company", "text", { showInList: true }),
        f("Service needed", "multiselect", { options: ["Website", "Mobile app", "SEO", "Social media", "Paid ads", "Custom software"], showInList: true }),
        f("Budget", "currency"),
        f("Decision timeline", "select", { options: ["Immediately", "This month", "This quarter", "Not decided"] }),
        f("Website", "url"),
      ],
      sources: ["Website", "LinkedIn", "Google Ads", "Meta Ads", "Clutch / directory", "Referral", "Cold outreach", "Other"],
      products: [],
      lostReasons: ["Budget too low", "Chose another vendor", "Project on hold", "Not the right fit", "No response"],
      modules: [
        mod("projects", "Projects", "Project", "Briefcase", [
          f("Project name", "text", { required: true, showInList: true }),
          f("Client", "text", { showInList: true }),
          f("Service", "select", { options: ["Website", "Mobile app", "SEO", "Social media", "Paid ads", "Custom software"] }),
          f("Value", "currency"),
          f("Start date", "date"),
          f("Deadline", "date", { showInList: true }),
          f("Status", "select", { options: ["Not started", "In progress", "In review", "Delivered", "On hold"], showInList: true }),
        ]),
      ],
    },
  },
  manufacturing: {
    label: "Manufacturing / B2B distribution",
    description: "Manufacturers, distributors, wholesalers, exporters",
    patch: {
      brand: { industry: "manufacturing & B2B distribution" },
      labels: { lead: "Enquiry", leads: "Enquiries", product: "Product", purchased: "Orders", rep: "Sales engineer" },
      stages: st([
        ["New enquiry", "open", C.blue], ["Contacted", "open", C.cyan], ["Sample / technical discussion", "open", C.violet],
        ["Quotation sent", "open", C.amber], ["Negotiation / PO pending", "open", C.orange],
        ...ENDINGS("PO received"),
      ]),
      customFields: [
        f("Company", "text", { showInList: true }),
        f("GST number", "text"),
        f("Product / part", "text", { showInList: true }),
        f("Quantity", "number"),
        f("Order value", "currency"),
        f("Customer type", "select", { options: ["Dealer", "Distributor", "OEM", "End user", "Export"] }),
        f("Required by", "date"),
      ],
      sources: ["IndiaMART", "TradeIndia", "Website", "Trade show", "Referral", "Existing customer", "Cold outreach", "Other"],
      products: [],
      lostReasons: ["Price too high", "Lead time too long", "Chose another supplier", "Specification mismatch", "No response"],
      modules: [
        mod("quotations", "Quotations", "Quotation", "FileText", [
          f("Quotation number", "text", { required: true, showInList: true }),
          f("Company", "text", { showInList: true }),
          f("Product / part", "text"),
          f("Quantity", "number"),
          f("Amount", "currency", { showInList: true }),
          f("Valid until", "date"),
          f("Status", "select", { options: ["Draft", "Sent", "Accepted", "Rejected", "Expired"], showInList: true }),
        ]),
      ],
    },
  },
  other: {
    label: "Other",
    description: "Anything else — describe your business and the AI will set it up",
    patch: {}, // the default workspace settings
  },
};

const INDUSTRY_KEYS = Object.keys(TEMPLATES);

// Public list for the onboarding screen (no patches).
const industries = () => INDUSTRY_KEYS.map((key) => ({ key, label: TEMPLATES[key].label, description: TEMPLATES[key].description, sources: TEMPLATES[key].patch.sources || [], modules: (TEMPLATES[key].patch.modules || []).map((m) => m.label) }));

// A deep copy of the template patch, so callers can change it freely.
const templatePatch = (key) => structuredClone((TEMPLATES[key] || TEMPLATES.other).patch);

// Sidebar for a set of modules: Dashboard, Leads, then the industry modules, then everything else in its usual order.
function navigationFor(modules = []) {
  const { BUILTIN_MENUS } = require("./navigation");
  const ids = BUILTIN_MENUS.map((m) => m.id);
  const at = ids.indexOf("leads") + 1;
  const order = [...ids.slice(0, at), ...modules.map((m) => `mod:${m.key}`), ...ids.slice(at)];
  return { items: order.map((id) => ({ id, label: "", visible: true })) };
}

module.exports = { TEMPLATES, INDUSTRY_KEYS, industries, templatePatch, navigationFor };
