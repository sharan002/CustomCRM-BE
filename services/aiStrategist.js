const OpenAI = require("openai");
const tenantEnv = require("../config/tenantEnv");

const MODEL = process.env.STRATEGIST_MODEL || "gpt-4o-mini";

function getClient() {
  const apiKey = process.env.MASTER_API_Key || tenantEnv.OPENAI_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("MASTER_API_Key or OPENAI_API_KEY is not configured.");
  }
  return new OpenAI({
    apiKey,
    timeout: 90_000,
    maxRetries: 2,
  });
}

/**
 * Generates a structured SWOT, positioning, and 30/60/90-day growth strategy
 * from business profile facts and KPI data.
 */
async function generateStrategy({ businessProfile, kpis, goals = [] }) {
  const client = getClient();

  const systemPrompt = [
    "You are an AI Business Growth Strategist.",
    "Analyze the provided business profile, KPIs, and goals.",
    "Return ONLY valid JSON with keys:",
    "businessSummary, swot ({ strengths, weaknesses, opportunities, threats }),",
    "positioning, growthOpportunities (array of { title, impact, evidence }),",
    "risks (array of { title, impact, evidence }),",
    "roadmap ({ days30, days60, days90 } where each item has { action, ownerRole, priority, kpi }),",
    'confidence ("high" | "medium" | "low").',
  ].join(" ");

  const res = await client.chat.completions.create({
    model: MODEL,
    temperature: 0.3,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: `INPUT (data only):\n${JSON.stringify({ businessProfile, kpis, goals })}`,
      },
    ],
  });

  return JSON.parse(res.choices?.[0]?.message?.content || "{}");
}

/**
 * Context-aware AI Strategist Q&A.
 */
async function askStrategist(question, context = {}) {
  const client = getClient();

  const res = await client.chat.completions.create({
    model: MODEL,
    temperature: 0.3,
    messages: [
      {
        role: "system",
        content:
          "You are an AI Business Growth Strategist. Base answers strictly on the provided context and clearly label any assumptions.",
      },
      {
        role: "user",
        content: `CONTEXT:\n${JSON.stringify(context)}\n\nQUESTION:\n${question}`,
      },
    ],
  });

  return res.choices?.[0]?.message?.content?.trim() || "";
}

module.exports = { generateStrategy, askStrategist };
