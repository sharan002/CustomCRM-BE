// Timezone helpers — everything "daily" (reports, crons, reminders-due-today) uses the CURRENT workspace's timezone
// (Settings → Connectors → Region, else the platform default), never the server's local timezone.
const env = require("../config/env");
const zone = () => env.timezone; // resolved at call time, per workspace

function dateString(d = new Date(), tz = zone()) {
  return new Date(d).toLocaleDateString("en-CA", { timeZone: tz }); // YYYY-MM-DD
}

// Offset (ms) of `tz` from UTC at instant `d`.
function tzOffsetMs(d, tz = zone()) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(d).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - (d.getTime() - d.getMilliseconds());
}

// [start, end] instants of a calendar day (YYYY-MM-DD) in the workspace timezone.
function dayBounds(dateStr = dateString(), tz = zone()) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
  const start = new Date(guess.getTime() - tzOffsetMs(guess, tz));
  const end = new Date(start.getTime() + 24 * 3600 * 1000 - 1);
  return { start, end };
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

function hhmm(d = new Date(), tz = zone()) {
  return new Date(d).toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

function weekday(d = new Date(), tz = zone()) {
  const s = new Date(d).toLocaleDateString("en-US", { timeZone: tz, weekday: "short" });
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(s);
}

module.exports = { dateString, dayBounds, addDays, hhmm, weekday, tzOffsetMs, zone };
Object.defineProperty(module.exports, "TZ", { get: zone, enumerable: true });
