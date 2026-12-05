// WhatsApp Billing & Template Usage (read-only, Meta Graph API).
// Needs WABA_ID + WHATSAPP_TOKEN (whatsapp_business_management) in .env.
const tenv = require('../config/tenantEnv'); // per-workspace connector values (SaaS)
const router = require('express').Router();
const { auth, requireAdmin } = require('../middleware/auth');
const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v24.0';

const metaGraphGet = async (path) => {
  const wabaId = (tenv.WABA_ID || '').trim();
  const token  = (tenv.WHATSAPP_TOKEN || '').trim();
  if (!wabaId || !token) {
    const e = new Error('WhatsApp is not connected — an admin can connect it in Connectors → WhatsApp');
    e.status = 500;
    throw e;
  }
  const url = path.startsWith('http')
    ? path
    : `https://graph.facebook.com/${META_GRAPH_VERSION}/${path}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(body?.error?.message || `Meta API error (${r.status})`);
    e.status = 502;
    throw e;
  }
  return body;
};

// YYYY-MM-DD → UNIX seconds at 00:00 UTC
const dayStartTs = (dateStr) => Math.floor(new Date(`${dateStr}T00:00:00Z`).getTime() / 1000);
const isDateStr  = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

const waDateRange = (req) => {
  const today = new Date().toISOString().split('T')[0];
  const monthAgo = new Date(Date.now() - 29 * 86400000).toISOString().split('T')[0];
  const startDate = isDateStr(req.query.startDate) ? req.query.startDate : monthAgo;
  const endDate   = isDateStr(req.query.endDate)   ? req.query.endDate   : today;
  // end is exclusive: start of the day after endDate, capped at "now"
  const start = dayStartTs(startDate);
  const end   = Math.min(dayStartTs(endDate) + 86400, Math.floor(Date.now() / 1000));
  return { startDate, endDate, start, end };
};

const round2 = (n) => Math.round((n || 0) * 100) / 100;

// Cost + message volume per pricing category / day
router.get('/whatsapp/billing/summary', auth, requireAdmin, async (req, res) => {
  try {
    const { startDate, endDate, start, end } = waDateRange(req);
    if (end <= start) {
      return res.status(400).json({ success: false, message: 'Invalid date range' });
    }
    const wabaId = (tenv.WABA_ID || '').trim();
    const phoneNumberId = (req.query.phoneNumberId || req.query.phone || '').trim();

    // 1. Fetch available registered phone numbers
    let phoneNumbers = [];
    try {
      const phoneRes = await metaGraphGet(`${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name`);
      phoneNumbers = phoneRes.data || [];
    } catch (e) {
      console.warn('Billing phone numbers fetch warning:', e.message);
    }

    const cleanDigits = (s) => String(s || '').replace(/\D/g, '');
    const reqDigits = cleanDigits(phoneNumberId);

    const selectedPhoneObj = phoneNumbers.find(
      p => p.id === phoneNumberId ||
           (reqDigits && cleanDigits(p.display_phone_number) === reqDigits) ||
           p.display_phone_number === phoneNumberId
    );

    const phoneDigits = selectedPhoneObj ? cleanDigits(selectedPhoneObj.display_phone_number) : reqDigits;
    const phoneId = selectedPhoneObj?.id || phoneNumberId;

    // 2. Query pricing analytics from Meta Graph API
    let data;
    if (phoneDigits && phoneNumberId !== 'all') {
      try {
        data = await metaGraphGet(
          `${wabaId}?fields=name,currency,pricing_analytics.start(${start}).end(${end})` +
          `.phone_numbers(['${phoneDigits}']).granularity(DAILY).dimensions(PHONE,PRICING_CATEGORY,PRICING_TYPE)`
        );
      } catch (err1) {
        try {
          data = await metaGraphGet(
            `${wabaId}?fields=name,currency,pricing_analytics.start(${start}).end(${end})` +
            `.phone_numbers(['${phoneDigits}']).granularity(DAILY).dimensions(PRICING_CATEGORY,PRICING_TYPE)`
          );
        } catch (err2) {
          try {
            data = await metaGraphGet(
              `${wabaId}?fields=name,currency,pricing_analytics.start(${start}).end(${end})` +
              `.granularity(DAILY).dimensions(PHONE,PRICING_CATEGORY,PRICING_TYPE)`
            );
          } catch (err3) {
            console.warn('Phone-filtered pricing query fallback to overall:', err3.message);
            data = await metaGraphGet(
              `${wabaId}?fields=name,currency,pricing_analytics.start(${start}).end(${end})` +
              `.granularity(DAILY).dimensions(PRICING_CATEGORY,PRICING_TYPE)`
            );
          }
        }
      }
    } else {
      data = await metaGraphGet(
        `${wabaId}?fields=name,currency,pricing_analytics.start(${start}).end(${end})` +
        `.granularity(DAILY).dimensions(PRICING_CATEGORY,PRICING_TYPE)`
      );
    }

    let points = (data.pricing_analytics?.data || []).flatMap(d => d.data_points || []);

    // Filter points if PHONE dimension was returned
    if (phoneDigits && phoneNumberId !== 'all') {
      const hasPhoneDimension = points.some(p => p.phone || p.phone_number || p.phone_id || p.phone_number_id);
      if (hasPhoneDimension) {
        points = points.filter(p => {
          const pDigits = cleanDigits(p.phone || p.phone_number || p.display_phone_number);
          const pId = String(p.phone_number_id || p.phone_id || p.phone || '');
          return (
            (pDigits && (pDigits === phoneDigits || pDigits.endsWith(phoneDigits) || phoneDigits.endsWith(pDigits))) ||
            (phoneId && pId === phoneId)
          );
        });
      }
    }

    const byCategoryMap = {};
    const dailyMap = {};
    let totalCost = 0, totalVolume = 0, billableVolume = 0;

    for (const p of points) {
      const cost   = Number(p.cost)   || 0;
      const volume = Number(p.volume) || 0;
      const category = p.pricing_category || 'UNKNOWN';
      const pricingType = p.pricing_type || 'UNKNOWN';
      const date = new Date(p.start * 1000).toISOString().split('T')[0];

      totalCost += cost;
      totalVolume += volume;
      if (pricingType === 'REGULAR') billableVolume += volume;

      const key = `${category}|${pricingType}`;
      byCategoryMap[key] = byCategoryMap[key] || { category, pricingType, volume: 0, cost: 0 };
      byCategoryMap[key].volume += volume;
      byCategoryMap[key].cost   += cost;

      dailyMap[date] = dailyMap[date] || { date, volume: 0, cost: 0 };
      dailyMap[date].volume += volume;
      dailyMap[date].cost   += cost;
    }

    const byCategory = Object.values(byCategoryMap)
      .map(r => ({ ...r, cost: round2(r.cost) }))
      .sort((a, b) => b.cost - a.cost);
    const daily = Object.values(dailyMap)
      .map(r => ({ ...r, cost: round2(r.cost) }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return res.json({
      success: true,
      dateRange: { startDate, endDate },
      account: {
        name: data.name || '',
        currency: data.currency || 'INR',
        selectedPhone: selectedPhoneObj?.display_phone_number || (phoneNumberId !== 'all' ? phoneNumberId : null),
      },
      phoneNumbers,
      totals: {
        cost: round2(totalCost),
        volume: totalVolume,
        billableVolume,
        avgCostPerBillable: billableVolume ? round2(totalCost / billableVolume) : 0,
      },
      byCategory,
      daily,
    });
  } catch (err) {
    console.error('WhatsApp billing summary error:', err.message);
    return res.status(err.status || 500).json({ success: false, message: err.message });
  }
});

// Templates with category/status + per-template sent/delivered/read/cost
const handleWhatsAppBillingTemplates = async (req, res) => {
  try {
    const { startDate, endDate, start, end } = waDateRange(req);
    if (end <= start) {
      return res.status(400).json({ success: false, message: 'Invalid date range' });
    }
    const wabaId = (tenv.WABA_ID || '').trim();

    // 1. All templates (follow pagination)
    const templates = [];
    let next = `${wabaId}/message_templates?fields=id,name,language,category,status&limit=100`;
    for (let page = 0; next && page < 10; page++) {
      const body = await metaGraphGet(next);
      templates.push(...(body.data || []));
      next = body.paging?.next || null;
    }

    // 2. Usage per template (max 10 ids / request, 90-day lookback)
    const usage = {};
    let analyticsError = '';
    const minStart = Math.floor(Date.now() / 1000) - 89 * 86400;
    const aStart = Math.max(start, minStart);
    const ids = templates.map(t => t.id);
    const chunks = [];
    for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));

    try {
      const results = await Promise.all(chunks.map(chunk =>
        metaGraphGet(
          `${wabaId}/template_analytics?start=${aStart}&end=${end}&granularity=daily` +
          `&metric_types=cost,delivered,read,sent&template_ids=[${chunk.join(',')}]`
        )
      ));
      for (const body of results) {
        for (const d of body.data || []) {
          for (const p of d.data_points || []) {
            const u = usage[p.template_id] = usage[p.template_id] || { sent: 0, delivered: 0, read: 0, cost: 0 };
            u.sent      += Number(p.sent)      || 0;
            u.delivered += Number(p.delivered) || 0;
            u.read      += Number(p.read)      || 0;
            for (const c of p.cost || []) {
              if (c.type === 'amount_spent') u.cost += Number(c.value) || 0;
            }
          }
        }
      }
    } catch (e) {
      analyticsError = e.message;
    }

    const rows = templates.map(t => {
      const u = usage[t.id] || { sent: 0, delivered: 0, read: 0, cost: 0 };
      return {
        id: t.id,
        name: t.name,
        language: t.language,
        category: t.category,
        status: t.status,
        sent: u.sent,
        delivered: u.delivered,
        read: u.read,
        cost: round2(u.cost),
      };
    }).sort((a, b) => (b.cost - a.cost) || (b.sent - a.sent) || a.name.localeCompare(b.name));

    return res.json({
      success: true,
      dateRange: { startDate, endDate },
      analyticsError,
      rows,
    });
  } catch (err) {
    console.error('WhatsApp billing templates error:', err.message);
    return res.status(err.status || 500).json({ success: false, message: err.message });
  }
};

router.get('/whatsapp/billing/templates', auth, requireAdmin, handleWhatsAppBillingTemplates);
router.get('/whatsapp/billing/template-usage', auth, requireAdmin, handleWhatsAppBillingTemplates);

module.exports = router;
