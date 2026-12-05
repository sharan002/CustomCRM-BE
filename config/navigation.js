// Sidebar menus and custom modules — the catalogue every part of the CRM agrees on.
//
// The front-end (src/App.tsx) has a screen for every built-in id below. A workspace can reorder, rename and hide them
// (settings.navigation) and add its own record modules (settings.modules → sidebar id "mod:<key>"). Studio pages built
// by the AI Studio appear as "ext:<pageId>". Settings, Connectors and Plan are not listed: they can never be hidden, so
// an admin can always get back to the controls.

// group "main" = the main list, "apps" = the "Connected Apps" group. roles = who may open it (unchanged by hiding).
const BUILTIN_MENUS = [
  { id: "dashboard", label: "Dashboard", group: "main", roles: ["admin", "user"] },
  { id: "leads", label: "Leads", group: "main", roles: ["admin", "user"] },
  { id: "purchased", label: "Purchased", group: "main", roles: ["admin", "user"] },
  { id: "revenue", label: "Revenue", group: "main", roles: ["admin", "user"] },
  { id: "notes", label: "Notes & Sheets", group: "main", roles: ["admin", "user", "hr"] },
  { id: "daily-report", label: "Daily Report", group: "main", roles: ["admin", "user"] },
  { id: "statistics", label: "Statistics", group: "main", roles: ["admin", "user"] },
  { id: "ai-mentor", label: "AI Mentor", group: "main", roles: ["admin", "user"] },
  { id: "sales-training", label: "Sales Training", group: "main", roles: ["admin", "user"] },
  { id: "employees", label: "Employees", group: "main", roles: ["admin", "hr"], feature: "attendance" },
  { id: "hr-management", label: "HR Management", group: "main", roles: ["admin"] },
  { id: "hr-portal", label: "HR Portal", group: "main", roles: ["admin", "hr"], feature: "hr" },
  { id: "review-meeting", label: "Review Meeting", group: "main", roles: ["admin", "user"] },
  { id: "team-chat", label: "Team Chat", group: "main", roles: ["admin", "user", "hr"] },
  { id: "whatsapp", label: "WhatsApp Manager", group: "apps", roles: ["admin", "user"], feature: "whatsapp" },
  { id: "meta-ads", label: "Meta Ads Manager", group: "apps", roles: ["admin"], feature: "metaAds" },
];
const BUILTIN_IDS = new Set(BUILTIN_MENUS.map((m) => m.id));

// Icons a custom module may use. Every name exists in the front-end's components/Icons.tsx.
const MODULE_ICONS = [
  "Members", "User", "UserCheck", "UserCog", "UserSearch", "Calendar", "CalendarCheck", "Clock", "Briefcase", "FileText",
  "Folder", "Layers", "ShoppingBag", "MapPin", "Target", "Star", "Shield", "ShieldCheck", "DollarSign", "Bank", "Grid",
  "Bell", "Presentation", "HardDrive", "ScheduleTasks", "BarChart3", "Eye", "Link",
];
const DEFAULT_MODULE_ICON = "Layers";

const FIELD_TYPES = ["text", "textarea", "number", "currency", "date", "select", "multiselect", "checkbox", "email", "phone", "url"];
const MODULE_ROLES = ["admin", "user", "hr"];

const LIMITS = { modules: 12, moduleFields: 30, navLabel: 40, moduleLabel: 40 };

// A navigation id is a built-in menu, a custom module ("mod:<key>") or a published Studio page ("ext:<id>").
const isNavId = (id) => BUILTIN_IDS.has(id) || /^mod:[a-z0-9][a-z0-9-]{0,39}$/.test(id) || /^ext:[a-z0-9][a-z0-9-]{0,39}$/.test(id);

module.exports = { BUILTIN_MENUS, BUILTIN_IDS, MODULE_ICONS, DEFAULT_MODULE_ICON, FIELD_TYPES, MODULE_ROLES, LIMITS, isNavId };
