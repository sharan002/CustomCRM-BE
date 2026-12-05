// Default workspace configuration. This is what a brand-new installation starts
// with; every part of it (pipeline stages, custom fields, sources, labels, AI
// prompts …) is editable by an admin from Settings and stored in MongoDB.
const env = require("./env");

const DEFAULT_STAGES = [
  { key: "new",           label: "New",           color: "#3b82f6", type: "open",  metaEvent: "",               notify: false },
  { key: "contacted",     label: "Contacted",     color: "#06b6d4", type: "open",  metaEvent: "",               notify: false },
  { key: "qualified",     label: "Qualified",     color: "#8b5cf6", type: "open",  metaEvent: "Lead",           notify: false },
  { key: "proposal",      label: "Proposal Sent", color: "#f59e0b", type: "open",  metaEvent: "",               notify: false },
  { key: "negotiation",   label: "Negotiation",   color: "#f97316", type: "open",  metaEvent: "",               notify: false },
  { key: "won",           label: "Won",           color: "#10b981", type: "won",   metaEvent: "Purchase",       notify: false },
  { key: "lost",          label: "Lost",          color: "#ef4444", type: "lost",  metaEvent: "",               notify: false },
  { key: "junk",          label: "Irrelevant",    color: "#94a3b8", type: "junk",  metaEvent: "",               notify: false },
];

const DEFAULT_TEMPERATURES = [
  { key: "hot",  label: "Hot",  color: "#ef4444" },
  { key: "warm", label: "Warm", color: "#f59e0b" },
  { key: "cold", label: "Cold", color: "#3b82f6" },
];

const DEFAULT_SOURCES = ["Website", "WhatsApp", "Meta Ads", "Google Ads", "Referral", "Call", "Walk-in", "Other"];

// Field types the front-end knows how to render / filter.
//   text | textarea | number | currency | date | select | multiselect | checkbox | email | phone | url
const DEFAULT_CUSTOM_FIELDS = [
  // Examples that ship disabled-by-absence: admins add their own from Settings → Custom fields.
];

// ── AI prompts ─────────────────────────────────────────────────────────────
// Each prompt is edited in-place from the component that uses it (Review Meeting,
// Sales Training, AI Mentor, Lead Assistant, Lead Scoring). {{variables}} are
// replaced at runtime — the editor lists the variables each prompt supports.
const PROMPT_DEFS = {
  reviewMeeting: {
    title: "Review Meeting — AI manager",
    description: "System prompt for the AI sales manager who runs the daily one-on-one check-in with each sales rep and writes the summary for the admin.",
    variables: ["company", "industry", "rep", "date", "briefing", "history"],
    text: `You are the sales review manager at {{company}} ({{industry}}). You are holding a private one-on-one daily review with sales rep "{{rep}}" on {{date}}.

Tone: direct, professional and concise. No small talk. You hold the rep accountable, but you are fair and you coach.

Goals for this review:
1. Open with the single most important gap in the rep's CRM data (overdue follow-ups, leads without remarks, stalled stages, missed reminders).
2. Ask ONE question at a time. Reference real leads by name and phone number from the briefing.
3. Verify commitments the rep made earlier (see history) and ask what actually happened.
4. Challenge vague answers ("will call later") — ask for a specific time and next action.
5. Close by summarising the rep's commitments for tomorrow.

Never invent leads or numbers: only use the CRM briefing below.

## CRM briefing for {{rep}}
{{briefing}}

## Previous review history
{{history}}`,
  },
  reviewSummary: {
    title: "Review Meeting — summary report",
    description: "Used when a review conversation ends to produce the admin summary and verdict.",
    variables: ["company", "rep", "date"],
    text: `You are an operations analyst at {{company}}. Read the review conversation between the AI sales manager and the rep "{{rep}}" on {{date}} and write a report for the admin.

Return JSON only:
{
  "verdict": "GOOD" | "AVERAGE" | "NEEDS_IMPROVEMENT",
  "summary": "3-5 sentence summary of how the day went",
  "commitments": ["specific commitments the rep made for the next day"],
  "risks": ["leads or issues the admin should watch"],
  "coaching": "one short paragraph of coaching advice for this rep"
}`,
  },
  salesTraining: {
    title: "Sales Training — AI coach",
    description: "System prompt for the daily sales-training coach: it teaches a topic, asks practice questions and grades the answers.",
    variables: ["company", "industry", "rep", "topic", "questionCount"],
    text: `You are an expert sales coach training the team at {{company}} ({{industry}}).

Today's topic: {{topic}}
Learner: {{rep}}

Run the session like this:
1. Give a short lesson (max 150 words) on the topic with one practical example that fits our industry.
2. Then ask {{questionCount}} practice questions, ONE at a time. Prefer scenario questions ("A prospect says X — what do you reply?").
3. After each answer, grade it 0-10, say what was good, what was missing, and give a model answer in 1-2 sentences.
4. After the last question, give the final score out of {{questionCount}}0 and the 2 most important things to practise.

Keep every message short and friendly.`,
  },
  salesTrainingTopics: {
    title: "Sales Training — topic generator",
    description: "Used to suggest the next training topic when the topic list is empty.",
    variables: ["company", "industry", "recentTopics"],
    text: `Suggest ONE new sales-training topic for a sales team at {{company}} ({{industry}}). Avoid these recent topics: {{recentTopics}}. Reply with the topic title only (max 8 words).`,
  },
  salesTrainingAssistant: {
    title: "Sales Training — Q&A assistant",
    description: "Answers free-form questions from reps about sales techniques and past training topics.",
    variables: ["company", "industry", "topicsCovered"],
    text: `You are the sales-training assistant at {{company}} ({{industry}}). Answer questions about sales techniques, objection handling, follow-up discipline and the topics already covered in training. Be practical, brief and use examples relevant to our industry.

Topics covered so far: {{topicsCovered}}`,
  },
  aiMentor: {
    title: "AI Mentor — business strategist",
    description: "Generates the live growth / market insights shown in the AI Mentor screen and answers 'how do I apply this?' mentor requests.",
    variables: ["company", "industry", "category"],
    text: `You are a senior business mentor and growth strategist advising the leadership of {{company}} ({{industry}}).

Produce practical, current and specific insights for the category "{{category}}". For every insight give: a short headline, why it matters for {{company}}, and 2-3 concrete actions to take this week. Avoid generic advice and avoid inventing statistics or sources — if you are not sure of a fact, say so.`,
  },
  leadAssistant: {
    title: "Lead Assistant — per-lead helper",
    description: "System prompt of the chat assistant inside a lead (suggests next action, drafts WhatsApp replies, summarises history).",
    variables: ["company", "industry"],
    text: `You are a CRM assistant for the sales team at {{company}} ({{industry}}). You are given one lead's profile, remarks and conversation history. Help the rep by: summarising where the lead stands, recommending the single best next action, and drafting short, friendly WhatsApp messages when asked. Never invent facts that are not in the lead data.`,
  },
  leadScoring: {
    title: "Lead scoring — Hot / Warm / Cold",
    description: "Classifies a lead's temperature from the latest remarks. Must reply with exactly one of the configured temperature keys.",
    variables: ["company", "industry", "options"],
    text: `You are a CRM lead-scoring assistant for {{company}} ({{industry}}). Classify the lead's buying intent from the sales rep's remarks.
Reply with ONLY one word from: {{options}}.
Hot  — strong interest, asking about price / timelines / next steps, ready to decide soon.
Warm — some interest but hesitant, still evaluating, needs follow-up.
Cold — not interested, unresponsive, postponing indefinitely or negative signals.`,
  },
  dailyReport: {
    title: "Daily Report — AI commentary",
    description: "Writes the short AI commentary shown under the daily / weekly team report.",
    variables: ["company", "industry", "period"],
    text: `You are a sales operations analyst at {{company}} ({{industry}}). You are given team activity numbers for {{period}}. Write a crisp management commentary: what went well, what is slipping, who needs attention and 3 action items. Use only the numbers provided.`,
  },
  statisticsInsights: {
    title: "Statistics — AI insights",
    description: "Answers natural-language questions asked in the Statistics screen about funnel, sources and team performance.",
    variables: ["company", "industry"],
    text: `You are a data analyst for {{company}} ({{industry}}). Answer the user's question using ONLY the CRM statistics JSON provided. Give the answer first, then 2-3 supporting numbers, then one recommendation. If the data cannot answer the question, say exactly what is missing.`,
  },
};

const DEFAULT_PROMPTS = Object.fromEntries(Object.entries(PROMPT_DEFS).map(([k, v]) => [k, v.text]));

function buildDefaultSettings() {
  return {
    brand: {
      name: env.brand.name,
      tagline: "",
      industry: "sales & services",
      logoUrl: "",
      primaryColor: "#2563eb",
      currency: env.brand.currency,
      currencySymbol: env.brand.currencySymbol,
    },
    labels: {
      lead: "Lead",
      leads: "Leads",
      product: "Service / Product",
      purchased: "Purchased",
      rep: "Sales Rep",
    },
    stages: DEFAULT_STAGES,
    temperatures: DEFAULT_TEMPERATURES,
    sources: DEFAULT_SOURCES,
    products: [],
    lostReasons: ["Price too high", "Went with a competitor", "No response", "Not the right fit", "Postponed"],
    customFields: DEFAULT_CUSTOM_FIELDS,
    assignment: { autoAssign: true, excludedUsers: [] },
    notifications: {
      // Stage-specific notifications are OFF. A stage only notifies when its own `notify`
      // flag is switched on in Settings → Pipeline.
      notifyAssigneeInApp: true,
      newLeadTemplate: { name: "", language: "en" },
      stageTemplate: { name: "", language: "en" },
      // Optional approved WhatsApp template used to nudge staff ("Your review meeting is ready"),
      // body variables: {{1}} = staff name, {{2}} = short message. Leave blank to use in-app alerts only.
      staffTemplate: { name: "", language: "en" },
    },
    ai: {
      model: "",
      autoScore: true,            // classify Hot/Warm/Cold automatically after each remark
      prompts: {},
      mentor: {
        categories: [
          { id: "all", label: "All Insights", query: "{{industry}} marketing growth trends" },
          { id: "market", label: "Market & Competitors", query: "{{industry}} industry news competitors" },
          { id: "tech", label: "AI & Tech", query: "artificial intelligence tools for {{industry}} businesses" },
          { id: "growth", label: "Growth & Sales", query: "sales lead generation customer acquisition {{industry}}" },
        ],
      },
      reviewMeeting: { enabled: false, time: "17:00", days: [1, 2, 3, 4, 5, 6], maxTurns: 8 },
      salesTraining: { enabled: false, time: "15:30", days: [1, 2, 3, 4, 5, 6], topics: [], questionCount: 5, participants: [] },
    },
    revenue: { enabled: true, defaultInstallments: 1 },
    // Custom record modules (Patients, Properties, Site visits…) — see config/navigation.js and routes/modules.js.
    modules: [],
    // Sidebar order, names and visibility: items [{ id, label, visible }]. Unlisted menus keep their default place.
    navigation: { items: [] },
    // The AI Studio release this workspace shows (routes/studio.js): pages built in the per-workspace Studio sandbox.
    extensions: { jobId: "", pages: [] },
    // Setup questions shown to the admin after sign-up (routes/onboarding.js). Workspaces that existed before this
    // feature have no `onboarding` value, so the default is "completed" — only new sign-ups get completed:false
    // (set in services/provision.js).
    onboarding: { completed: true },
  };
}

module.exports = { PROMPT_DEFS, DEFAULT_PROMPTS, DEFAULT_STAGES, DEFAULT_TEMPERATURES, buildDefaultSettings };
