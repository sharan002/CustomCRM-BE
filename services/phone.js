const env = require("../config/env");

// Normalises any typed number to digits-only international format (no "+").
//   "98765 43210"        -> "<DEFAULT_COUNTRY_CODE>9876543210"
//   "+1 (415) 555-0100"  -> "14155550100"
//   "0098765…" / leading 0 handled.
function normalizePhone(raw, defaultCc = env.defaultCountryCode) {
  if (raw === undefined || raw === null) return "";
  let s = String(raw).trim();
  const hadPlus = s.startsWith("+");
  let d = s.replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  else if (!hadPlus) {
    if (d.startsWith("0")) d = d.replace(/^0+/, "");
    // national number without country code (<= 10 digits) -> prepend default code
    if (defaultCc && d.length <= 10) d = defaultCc + d;
  }
  return d;
}

const isValidPhone = (p) => /^\d{8,15}$/.test(p || "");

module.exports = { normalizePhone, isValidPhone };
