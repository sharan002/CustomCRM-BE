// Attendance.js
// ---------------------------------------------------------------------------
// Self-contained employee attendance + timesheet feature.
//
// How it works
//   1. An employee (User with role "employee", or any user with attendanceEnabled) texts "login" / "logout" to the
//      company WhatsApp number. the WhatsApp webhook forwards just those two words to
//      POST /attendance/whatsapp-command (every other message is untouched).
//   2. "login" and "logout" must both be done from the office. WhatsApp cannot
//      tell us the sender's location, so we reply with a short-lived one-time link
//      (token purpose "login" or "logout"). When the employee opens it, the page
//      asks the phone for its GPS location and POSTs it to /attendance/verify/:token.
//      We measure the distance from the office coordinates (OFFICE_LAT/OFFICE_LNG)
//      and only store the login/logout time if the employee is within
//      OFFICE_RADIUS_M metres of the office. The logout reply shows hours worked.
//   3. (see 2)
//   4. 5 minutes before an employee's logout time (shiftEnd) they get a
//      reminder. If they never log out, the day is marked "absent" and a
//      message goes out at 12:01 AM the next day.
//   5. Admin-only routes under /attendance/* feed the "Employees" tab.
//
// Wiring (index.js):
//     require("./modules/Attendance").registerAttendanceRoutes(app, auth, { sendWhatsAppText, cleanIndianMobileNumber });  // see server.js
//
// Env:
//     OFFICE_LAT, OFFICE_LNG  office location in decimal degrees, e.g.
//                             OFFICE_LAT=12.9716  OFFICE_LNG=77.5946
//     OFFICE_RADIUS_M         (optional) how close, in metres, the employee must
//                             be to the office to log in. Default 20.
//     OFFICE_GEO_ACCURACY_CAP (optional) metres of the phone's own reported GPS
//                             accuracy that are added to OFFICE_RADIUS_M, so a
//                             phone that is genuinely at the office but only
//                             knows its position to ±X m still passes. Capped at
//                             this value. Default 50. Set to 0 for a strict check.
//     ATTENDANCE_PUBLIC_URL   (defaults to PUBLIC_URL) public base URL of this API, used to build the
//                             login link, e.g. https://crm-api.yourcompany.com
//     ATTENDANCE_SECRET       (optional) shared secret; if set, the caller must
//                             send it as the x-attendance-secret header
//     ATTENDANCE_WEEKLY_OFF   (optional) comma separated weekday numbers that
//                             are not working days, 0=Sunday. Default "0"
//     WhatsApp credentials   (WHATSAPP_TOKEN + WA_PHONE_NUMBER_ID) are used to send messages & the PDF
//     ATTENDANCE_REPORT_TEMPLATE        (recommended) name of an approved WhatsApp
//                             template with a DOCUMENT header and 2 body
//                             variables ({{1}} name, {{2}} month). Needed because
//                             the 7th-of-month report is sent outside WhatsApp's
//                             24-hour window; without it a plain document message
//                             is tried, which only works if the employee messaged
//                             the company number in the last 24 hours.
//     ATTENDANCE_REPORT_TEMPLATE_LANG   (optional) template language, default "en"
//
// Monthly report: on the 7th (10:00 workspace time) every tracked employee is sent last
// month's attendance PDF on WhatsApp. The same PDF can be downloaded by an
// admin from the employee's page (GET /attendance/employee/:id/report.pdf).
// ---------------------------------------------------------------------------

const tenv = require("../config/tenantEnv"); // per-workspace connector values (SaaS)
const crypto = require("crypto");
const mongoose = require("mongoose");
const { tenantModel } = require("../services/tenancy");
const PDFDocument = require("pdfkit");

const envCfg = require("../config/env"); // envCfg.timezone = the current workspace's timezone
const { tzOffsetMs } = require("../services/time");
const waClient = require("../integrations/whatsapp");
const TOKEN_TTL_MS = 10 * 60 * 1000;
const cron = require("node-cron");

// --- Schemas -----------------------------------------------------------
const attendanceSchema = new mongoose.Schema(
  {
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    userNumber: { type: String },
    username: { type: String },
    date: { type: String, required: true }, // IST calendar day, YYYY-MM-DD
    status: { type: String, enum: ["present", "leave", "holiday", "absent"], default: "present" },
    loginTime: { type: Date, default: null },
    logoutTime: { type: Date, default: null },
    shiftStart: { type: String, default: "" }, // HH:mm snapshot at login time
    lateMinutes: { type: Number, default: 0 },
    workedMinutes: { type: Number, default: null },
    loginIp: { type: String, default: "" },
    loginLat: { type: Number, default: null },
    loginLng: { type: Number, default: null },
    loginAccuracy: { type: Number, default: null }, // phone's reported GPS accuracy, metres
    logoutIp: { type: String, default: "" },
    logoutLat: { type: Number, default: null },
    logoutLng: { type: Number, default: null },
    logoutAccuracy: { type: Number, default: null },
    source: { type: String, enum: ["whatsapp", "manual"], default: "whatsapp" },
    autoClosed: { type: Boolean, default: false }, // legacy: closed by the old fixed cut-off
    reminderSent: { type: Boolean, default: false }, // "shift ends in 5 min" reminder sent
    absentNotified: { type: Boolean, default: false }, // "marked absent" message sent
  },
  { timestamps: true }
);
attendanceSchema.index({ employeeId: 1, date: 1 }, { unique: true });

const attendanceTokenSchema = new mongoose.Schema({
  token: { type: String, required: true, unique: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, required: true },
  purpose: { type: String, enum: ["login", "logout"], default: "login" }, // what the link confirms
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  usedAt: { type: Date, default: null },
});

// Company-wide holidays (apply to every employee).
const holidaySchema = new mongoose.Schema({
  date: { type: String, required: true, unique: true }, // YYYY-MM-DD
  name: { type: String, default: "Holiday" },
});
const EmployeeHoliday = tenantModel("EmployeeHoliday", holidaySchema, "employeeholidays");

// Short-lived public link WhatsApp downloads the monthly PDF from. Kept apart from
// AttendanceToken so a report link can never be used as a login link.
const reportFileSchema = new mongoose.Schema({
  token: { type: String, required: true, unique: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, required: true },
  month: { type: String, required: true }, // YYYY-MM
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
const ReportFile = tenantModel("EmployeeAttendanceReportFile", reportFileSchema, "employeeattendancereportfiles");

// One row per employee+month once the report went out, so it is never sent twice.
const reportLogSchema = new mongoose.Schema({
  employeeId: { type: mongoose.Schema.Types.ObjectId, required: true },
  month: { type: String, required: true },
  sentAt: { type: Date, default: Date.now },
});
reportLogSchema.index({ employeeId: 1, month: 1 }, { unique: true });
const ReportLog = tenantModel("EmployeeAttendanceReportLog", reportLogSchema, "employeeattendancereportlogs");

// Named EmployeeAttendance: Schema.js already registers a different "Attendance" model.
const EmployeeAttendance = tenantModel("EmployeeAttendance", attendanceSchema, "employeeattendances");
const AttendanceToken = tenantModel("EmployeeAttendanceToken", attendanceTokenSchema, "employeeattendancetokens");

// --- Time helpers (everything is reasoned about in IST) -------------------
const istDate = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: envCfg.timezone });

function istMinutesOfDay(d) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: envCfg.timezone, hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(d)
    .reduce((acc, p) => ((acc[p.type] = p.value), acc), {});
  return (parseInt(parts.hour, 10) % 24) * 60 + parseInt(parts.minute, 10);
}

const fmtShiftLabel = (hhmm) => {
  const [h, m] = String(hhmm).split(":").map(Number);
  return `${String(((h + 11) % 12) + 1).padStart(2, "0")}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
};

const fmtTime = (d) =>
  d ? d.toLocaleTimeString("en-IN", { timeZone: envCfg.timezone, hour: "2-digit", minute: "2-digit", hour12: true }) : "—";

function fmtDuration(mins) {
  if (mins == null) return "—";
  const m = Math.max(0, Math.round(mins));
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h ? `${h}h ${r}m` : `${r}m`;
}

function shiftToMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const mi = parseInt(m[2], 10);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

// Wall-clock time in the workspace timezone -> real instant.
const istToDate = (dateStr, hhmm) => {
  const guess = new Date(`${dateStr}T${hhmm.padStart(5, "0")}:00Z`);
  return new Date(guess.getTime() - tzOffsetMs(guess, envCfg.timezone));
};

function weeklyOff() {
  const raw = tenv.ATTENDANCE_WEEKLY_OFF;
  const list = (raw === undefined ? "0" : raw)
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => !Number.isNaN(n));
  return new Set(list);
}

const dayOfWeek = (dateStr) => new Date(`${dateStr}T00:00:00Z`).getUTCDay();

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// --- Office location check -----------------------------------------------
// The request's public IP is still recorded (for audit) but no longer gates
// login — the phone's GPS location does.
function clientIp(req) {
  const hops = (req.headers["x-forwarded-for"] || "").toString().split(",").map((s) => s.trim()).filter(Boolean);
  const ip = hops[hops.length - 1] || req.socket?.remoteAddress || "";
  return ip.replace(/^::ffff:/, "");
}

const toRad = (deg) => (deg * Math.PI) / 180;

// Great-circle distance between two lat/lng points, in metres (haversine).
function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000; // Earth radius in metres
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const numEnv = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : fallback;
};

// Returns { ok, distance, allowance } for a reported GPS position. The office
// coordinates must be configured (OFFICE_LAT/OFFICE_LNG) or `ok` is null, which
// the caller treats as "not configured". The phone's own accuracy (±metres) is
// added to the radius, capped at OFFICE_GEO_ACCURACY_CAP, so a genuine employee
// whose phone is only sure of its position to ±X m is not unfairly rejected.
function checkOfficeLocation(lat, lng, accuracy) {
  const oLat = Number(tenv.OFFICE_LAT);
  const oLng = Number(tenv.OFFICE_LNG);
  if (!Number.isFinite(oLat) || !Number.isFinite(oLng)) return { ok: null };
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { ok: false, distance: null, allowance: 0 };

  const radius = numEnv("OFFICE_RADIUS_M", 20);
  const accuracyCap = numEnv("OFFICE_GEO_ACCURACY_CAP", 50);
  const accAllowance = Math.min(Math.max(0, Number(accuracy) || 0), Math.max(0, accuracyCap));
  const allowance = radius + accAllowance;
  const distance = distanceMeters(oLat, oLng, lat, lng);
  return { ok: distance <= allowance, distance, allowance };
}

// Who is tracked for attendance: every "employee" plus any user with the flag on.
const TRACKED = { $or: [{ role: "employee" }, { attendanceEnabled: true }] };

// --- Summary ---------------------------------------------------------------
// Builds the per-day rows + totals for one employee over one month.
function buildMonthSummary(employee, records, month, holidays = new Map()) {
  const off = weeklyOff();
  const monthStart = `${month}-01`;
  const [y, m] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const monthEnd = `${month}-${String(lastDay).padStart(2, "0")}`;
  const today = istDate();
  const joined = employee.attendanceStart || istDate(employee._id.getTimestamp());

  const byDate = new Map(records.map((r) => [r.date, r]));
  const days = [];
  // One compact entry for EVERY day of the month (the calendar grid in the UI).
  // Weekly-off days (Sundays) show as "holiday"; attendance on a holiday is flagged.
  const calendar = [];
  const totals = { presentDays: 0, lateDays: 0, lateMinutes: 0, leaveDays: 0, absentDays: 0, workedMinutes: 0, holidayDays: 0, workingDays: 0 };

  for (let d = monthStart; d <= monthEnd; d = addDays(d, 1)) {
    const rec = byDate.get(d);
    const isOffDay = off.has(dayOfWeek(d));
    const holidayName = holidays.get(d);
    let status;
    if (rec && rec.status === "holiday") status = "holiday";
    else if (rec && rec.status === "leave") status = "leave";
    else if (rec && rec.status === "absent") status = "absent";
    else if (rec && rec.loginTime) status = "present";
    else if (d < joined) status = "upcoming";
    else if (isOffDay) status = d >= today ? "upcoming" : "off";
    else if (holidayName) status = "holiday";
    else if (d >= today) status = "upcoming";
    else status = "leave"; // working day in the past with no attendance

    // Working days so far: not a weekly off / holiday, on or after joining, up to today.
    if (d >= joined && d <= today && !isOffDay && status !== "holiday") totals.workingDays++;

    if (status === "present") {
      totals.presentDays++;
      if (rec.lateMinutes > 0) {
        totals.lateDays++;
        totals.lateMinutes += rec.lateMinutes;
      }
      if (rec.workedMinutes != null) totals.workedMinutes += rec.workedMinutes;
    } else if (status === "leave" && (d < today || rec)) {
      totals.leaveDays++;
    } else if (status === "absent") {
      totals.absentDays++;
    } else if (status === "holiday") {
      totals.holidayDays++;
    }

    let calStatus = status;
    if (calStatus === "off" || (calStatus === "upcoming" && (isOffDay || holidayName))) calStatus = "holiday";
    else if (calStatus === "upcoming" && d < joined) calStatus = "none";
    calendar.push({
      date: d,
      status: calStatus,
      lateMinutes: calStatus === "present" ? rec?.lateMinutes || 0 : 0,
      holidayWork: calStatus === "present" && (isOffDay || !!holidayName),
      holidayName: holidayName || (isOffDay ? (dayOfWeek(d) === 0 ? "Sunday" : "Weekly off") : null),
    });

    if (rec || status === "leave" || status === "off" || status === "holiday") {
      days.push({
        date: d,
        status,
        loginTime: rec?.loginTime || null,
        logoutTime: rec?.logoutTime || null,
        lateMinutes: rec?.lateMinutes || 0,
        workedMinutes: rec?.workedMinutes ?? null,
        shiftStart: rec?.shiftStart || employee.shiftStart || "",
        source: rec?.source || null,
        autoClosed: !!rec?.autoClosed,
        holidayName: holidayName || null,
      });
    }
  }
  return { month, totals, days, calendar };
}

// --- PDF report --------------------------------------------------------------
const monthLabel = (month) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });

// Previous calendar month of a YYYY-MM-DD date, as YYYY-MM.
const prevMonth = (dateStr) => {
  const [y, m] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
};

// pdfkit's built-in Helvetica only has Latin-1 glyphs: collapse the narrow/no-break
// spaces and em dashes that toLocale*String emits.
const pdfText = (s) => String(s ?? "").replace(/\s+/g, " ").replace(/—/g, "-");

// Same colour language as the calendar in the CRM UI.
const PDF_STYLE = {
  present: { fill: "#d1fae5", stroke: "#6ee7b7", text: "#047857", code: "P" },
  late: { fill: "#fef9c3", stroke: "#fde047", text: "#a16207", code: "LT" },
  leave: { fill: "#fee2e2", stroke: "#fca5a5", text: "#b91c1c", code: "L" },
  holiday: { fill: "#e0f2fe", stroke: "#7dd3fc", text: "#0369a1", code: "H" },
  holidayWork: { fill: "#f3e8ff", stroke: "#d8b4fe", text: "#7e22ce", code: "P" },
  absent: { fill: "#ffedd5", stroke: "#fdba74", text: "#c2410c", code: "M" },
  none: { fill: "#f8fafc", stroke: "#e2e8f0", text: "#94a3b8", code: "-" },
};

function pdfKind(c) {
  if (c.holidayWork) return "holidayWork";
  if (c.status === "present") return c.lateMinutes > 0 ? "late" : "present";
  return PDF_STYLE[c.status] ? c.status : "none";
}

function pdfStatusText(c) {
  switch (pdfKind(c)) {
    case "present": return "Present";
    case "late": return "Present (late)";
    case "holidayWork": return `Worked on ${c.holidayName || "holiday"}`;
    case "leave": return "Leave";
    case "absent": return "Logout missed";
    case "holiday": return c.holidayName || "Holiday";
    default: return c.status === "upcoming" ? "Upcoming" : "Not joined";
  }
}

// Renders one employee's month (a buildMonthSummary result) as an A4 PDF buffer.
function buildAttendancePdf(employee, summary) {
  return new Promise((resolve, reject) => {
    const { month, totals, days, calendar } = summary;
    const doc = new PDFDocument({ size: "A4", margin: 36, info: { Title: `Attendance Report - ${monthLabel(month)}` } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      const L = 36;
      const W = 523;
      // Single-line text. `ellipsis` trims to `width` ourselves (pdfkit would wrap onto the next row).
      const put = (text, x, y, { ellipsis, ...opts } = {}) => {
        let s = pdfText(text);
        if (ellipsis && opts.width && doc.widthOfString(s) > opts.width) {
          while (s.length > 1 && doc.widthOfString(`${s}...`) > opts.width) s = s.slice(0, -1);
          s = `${s.trimEnd()}...`;
        }
        return doc.text(s, x, y, { lineBreak: false, ...opts });
      };

      // Header band + employee
      doc.rect(L, 36, W, 54).fill("#1e293b");
      doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(18);
      put("Attendance Report", L + 16, 53);
      doc.font("Helvetica").fontSize(13);
      put(monthLabel(month), L, 57, { width: W - 16, align: "right" });

      doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(15);
      put(employee.username || "Employee", L, 106, { width: W });
      const hasShift = shiftToMinutes(employee.shiftStart) != null && shiftToMinutes(employee.shiftEnd) != null;
      doc.fillColor("#64748b").font("Helvetica").fontSize(10);
      put(
        `${employee.userNumber || ""}${hasShift ? `   |   Shift ${fmtShiftLabel(employee.shiftStart)} - ${fmtShiftLabel(employee.shiftEnd)}` : ""}`,
        L, 127, { width: W }
      );

      // Summary boxes
      const holidayWorked = calendar.filter((c) => c.holidayWork).length;
      const boxes = [
        { label: "Total days", value: calendar.length, color: "#0f172a" },
        { label: "Working days", value: totals.workingDays, color: "#0f172a" },
        { label: "Present days", value: totals.presentDays, color: "#047857" },
        { label: "Leave", value: totals.leaveDays, color: "#b91c1c" },
        { label: "Late coming", value: totals.lateDays, color: "#a16207", sub: totals.lateDays ? `${fmtDuration(totals.lateMinutes)} total` : "" },
        { label: "Holiday work", value: holidayWorked, color: "#7e22ce", sub: "Sunday / holiday" },
        { label: "Logout missed", value: totals.absentDays, color: "#c2410c" },
        {
          label: "Hours worked", value: fmtDuration(totals.workedMinutes), color: "#4338ca",
          sub: totals.presentDays ? `avg ${fmtDuration(totals.workedMinutes / totals.presentDays)} / day` : "",
        },
      ];
      const gap = 8;
      const bw = (W - gap * 3) / 4;
      const bh = 50;
      boxes.forEach((b, i) => {
        const x = L + (i % 4) * (bw + gap);
        const y = 156 + Math.floor(i / 4) * (bh + gap);
        doc.roundedRect(x, y, bw, bh, 6).lineWidth(0.8).fillAndStroke("#ffffff", "#e2e8f0");
        doc.fillColor("#94a3b8").font("Helvetica-Bold").fontSize(7);
        put(b.label.toUpperCase(), x + 10, y + 8, { width: bw - 20 });
        doc.fillColor(b.color).fontSize(16);
        put(b.value, x + 10, y + 18, { width: bw - 20 });
        if (b.sub) {
          doc.fillColor("#94a3b8").font("Helvetica").fontSize(7);
          put(b.sub, x + 10, y + 38, { width: bw - 20 });
        }
      });

      // Calendar (Monday first, so Sundays line up in the last column)
      doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(11);
      put("Monthly calendar", L, 280);
      const cw = W / 7;
      const ch = 40;
      doc.fillColor("#94a3b8").fontSize(7.5);
      ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"].forEach((d, i) => put(d, L + i * cw, 300, { width: cw, align: "center" }));
      const top = 314;
      const offset = (dayOfWeek(calendar[0].date) + 6) % 7;
      calendar.forEach((c, i) => {
        const idx = offset + i;
        const x = L + (idx % 7) * cw;
        const y = top + Math.floor(idx / 7) * ch;
        const kind = pdfKind(c);
        const s = PDF_STYLE[kind];
        doc.roundedRect(x + 2, y + 2, cw - 4, ch - 4, 5).lineWidth(0.8).fillAndStroke(s.fill, s.stroke);
        doc.fillColor(s.text).font("Helvetica-Bold").fontSize(9);
        put(Number(c.date.slice(8)), x + 8, y + 7);
        doc.fontSize(12);
        put(s.code, x + 2, y + 14, { width: cw - 4, align: "center" });
        const named = c.holidayName && c.holidayName !== "Sunday" && c.holidayName !== "Weekly off";
        const sub = kind === "late" ? fmtDuration(c.lateMinutes) : named && (kind === "holiday" || kind === "holidayWork") ? c.holidayName : "";
        if (sub) {
          doc.font("Helvetica").fontSize(6.5);
          put(sub, x + 4, y + 29, { width: cw - 8, align: "center", ellipsis: true });
        }
      });

      // Legend
      const legendY = top + Math.ceil((offset + calendar.length) / 7) * ch + 10;
      const legend = [
        ["present", "Present"], ["late", "Late"], ["leave", "Leave"],
        ["holiday", "Holiday / Sunday"], ["holidayWork", "Worked on holiday"], ["absent", "Logout missed"],
      ];
      let lx = L;
      legend.forEach(([kind, label]) => {
        const s = PDF_STYLE[kind];
        doc.roundedRect(lx, legendY, 14, 14, 3).lineWidth(0.8).fillAndStroke(s.fill, s.stroke);
        doc.fillColor(s.text).font("Helvetica-Bold").fontSize(7);
        put(s.code, lx, legendY + 4, { width: 14, align: "center" });
        doc.fillColor("#475569").font("Helvetica").fontSize(8);
        put(label, lx + 19, legendY + 3);
        lx += 19 + doc.widthOfString(pdfText(label)) + 16;
      });

      // Day-wise table
      doc.addPage();
      doc.fillColor("#0f172a").font("Helvetica-Bold").fontSize(11);
      put(`Day-wise details - ${monthLabel(month)}`, L, 36);
      const cols = [
        { h: "Date", w: 85 }, { h: "Status", w: 150 }, { h: "Login", w: 65 },
        { h: "Logout", w: 80 }, { h: "Late by", w: 60 }, { h: "Worked", w: 83 },
      ];
      let y = 58;
      doc.rect(L, y, W, 20).fill("#f1f5f9");
      doc.fillColor("#64748b").font("Helvetica-Bold").fontSize(8);
      let x = L;
      cols.forEach((c) => { put(c.h.toUpperCase(), x + 8, y + 6, { width: c.w - 12 }); x += c.w; });
      y += 20;

      const byDate = new Map(days.map((d) => [d.date, d]));
      const rowH = 18;
      calendar.forEach((c, i) => {
        const rec = byDate.get(c.date);
        const kind = pdfKind(c);
        if (i % 2) doc.rect(L, y, W, rowH).fill("#f8fafc");
        const logout = rec?.loginTime && !rec.logoutTime ? (c.status === "absent" ? "missed" : "not logged out") : fmtTime(rec?.logoutTime);
        const cells = [
          new Date(`${c.date}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", weekday: "short", timeZone: "UTC" }),
          pdfStatusText(c),
          fmtTime(rec?.loginTime),
          logout,
          c.status === "present" ? (c.lateMinutes > 0 ? fmtDuration(c.lateMinutes) : "On time") : "-",
          rec?.workedMinutes != null ? fmtDuration(rec.workedMinutes) : "-",
        ];
        x = L;
        cells.forEach((text, ci) => {
          doc.fillColor(ci === 1 ? PDF_STYLE[kind].text : "#334155").font(ci === 1 ? "Helvetica-Bold" : "Helvetica").fontSize(8.5);
          put(text, x + 8, y + 5, { width: cols[ci].w - 12, ellipsis: true });
          x += cols[ci].w;
        });
        y += rowH;
      });

      doc.fillColor("#94a3b8").font("Helvetica").fontSize(8);
      put(
        `Generated on ${new Date().toLocaleString("en-IN", { timeZone: envCfg.timezone, dateStyle: "medium", timeStyle: "short" })} (${envCfg.timezone})`,
        L, y + 14, { width: W }
      );
    } catch (err) {
      reject(err);
    }
    doc.end();
  });
}

const publicEmployee = (u) => ({
  _id: u._id,
  username: u.username,
  userNumber: u.userNumber,
  role: u.role,
  shiftStart: u.shiftStart || "",
  shiftEnd: u.shiftEnd || "",
});

// --- Page shown when an employee opens the login link -------------------
function resultPage({ ok, title, message, token, purpose = "login" }) {
  const color = ok ? "#059669" : "#dc2626";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Attendance</title>
<style>body{font-family:system-ui,sans-serif;background:#f1f5f9;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.c{background:#fff;border-radius:16px;padding:32px 24px;max-width:360px;width:90%;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.08)}
h1{font-size:20px;color:${color};margin:0 0 8px}p{color:#475569;font-size:15px;line-height:1.5;margin:0}</style></head>
<body><div class="c"><h1 id="t">${title}</h1><p id="m">${message}</p></div>
${
  token
    ? `<script>
var t=document.getElementById("t"),m=document.getElementById("m");
function show(ok,title,msg){t.textContent=title;t.style.color=ok?"#059669":"#dc2626";m.textContent=msg;}
function post(body){
  // Coordinates go in the query string (survives reverse proxies that drop the
  // POST body) AND the JSON body, so the server can read whichever arrives.
  var q=Object.keys(body).filter(function(k){return body[k]!=null;})
    .map(function(k){return k+"="+encodeURIComponent(body[k]);}).join("&");
  fetch(location.pathname+(q?"?"+q:""),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})
  .then(function(r){return r.json();}).then(function(d){show(d.ok,d.title,d.message);})
  .catch(function(){show(false,"Something went wrong","Please check your connection and try again.");});
}
var G=navigator.geolocation;
if(!G){show(false,"Location not supported","Please open this link in your phone's browser (Chrome).");}
else{
  show(true,"Getting your location…","Please allow location access. Getting a GPS fix can take up to a minute — keep this page open.");
  var done=false,best=null,watchId=null,timer=null;
  function stop(){try{if(watchId!=null)G.clearWatch(watchId);}catch(e){}if(timer)clearTimeout(timer);watchId=null;timer=null;}
  function ok(pos){if(done)return;done=true;stop();var c=pos.coords;post({lat:c.latitude,lng:c.longitude,accuracy:c.accuracy});}
  function err(code){if(done)return;done=true;stop();
    if(code===1)show(false,"Location blocked","Allow location access for this site (and turn on your phone's Location), then send \\"${purpose}\\" on WhatsApp again.");
    else post({lat:null,lng:null,accuracy:null,geoError:String(code||"timeout")});}
  function onFix(pos){best=pos;if(pos&&pos.coords&&pos.coords.accuracy!=null&&pos.coords.accuracy<=50)ok(pos);}
  // Keep watching until a good fix arrives; indoors the first readings are rough.
  try{watchId=G.watchPosition(onFix,function(e){if(e&&e.code===1)err(1);},{enableHighAccuracy:true,timeout:60000,maximumAge:0});}catch(e){}
  // Fast network-based fallback so we are not stuck waiting on GPS alone.
  try{G.getCurrentPosition(onFix,function(e){if(e&&e.code===1)err(1);},{enableHighAccuracy:false,timeout:30000,maximumAge:120000});}catch(e){}
  // After 45s, use the best fix we have, else report the failure.
  timer=setTimeout(function(){if(best)ok(best);else err("timeout");},45000);
}
</script>`
    : ""
}</body></html>`;
}

// --- Routes ----------------------------------------------------------------
function registerAttendanceRoutes(app, auth, { sendWhatsAppText, cleanIndianMobileNumber }) {
  const { User } = require("../models");

  const adminOnly = (req, res, next) => {
    if (req.user?.role !== "admin") return res.status(403).json({ success: false, message: "Admin access required" });
    next();
  };

  // A day that has ended with a login but no logout is marked absent. Only
  // WhatsApp-recorded days are touched, so an admin's manual fix is never
  // overwritten. Safe to call repeatedly.
  async function markForgottenLogouts() {
    const today = istDate();
    const res = await EmployeeAttendance.updateMany(
      { status: "present", source: "whatsapp", loginTime: { $ne: null }, logoutTime: null, date: { $lt: today } },
      { $set: { status: "absent" } }
    );
    return res.modifiedCount || 0;
  }

  // Send the "marked absent" message once per day (yesterday or the day before,
  // so a server that was down at 12:01 AM still catches up without spamming).
  async function notifyAbsent() {
    const today = istDate();
    const recs = await EmployeeAttendance.find({
      status: "absent",
      source: "whatsapp",
      absentNotified: false,
      date: { $in: [addDays(today, -1), addDays(today, -2)] },
    });
    for (const r of recs) {
      await sendWhatsAppText(
        r.userNumber,
        `Hi ${r.username}, yesterday (${r.date}) you were marked as absent because you did not log out. Please contact the admin.`
      );
      r.absentNotified = true;
      await r.save();
    }
  }

  // Reminder 5 minutes before each logged-in employee's logout time.
  async function sendShiftEndReminders() {
    const now = new Date();
    const open = await EmployeeAttendance.find({
      date: istDate(now),
      status: "present",
      loginTime: { $ne: null },
      logoutTime: null,
      reminderSent: false,
    });
    if (!open.length) return;
    const users = await User.find({ _id: { $in: open.map((r) => r.employeeId) } }).lean();
    const nowMin = istMinutesOfDay(now);
    for (const r of open) {
      const u = users.find((x) => String(x._id) === String(r.employeeId));
      const endMin = shiftToMinutes(u?.shiftEnd);
      if (endMin == null || nowMin < endMin - 5 || nowMin > endMin) continue;
      await sendWhatsAppText(
        r.userNumber,
        `⏰ Hi ${r.username}, your shift ends at ${fmtShiftLabel(u.shiftEnd)} (in about 5 minutes).\n` +
          `Please send *logout* and tap the link while you're *at the office* — if you forget, today will be marked as absent.`
      );
      r.reminderSent = true;
      await r.save();
    }
  }

  const logCron = (label) => (e) => console.error(`❌ attendance ${label} failed:`, e.message);
  // SaaS: each job runs once per workspace that has attendance in its plan, inside that workspace's context.
  const tenancy = require("../services/tenancy");
  const perWorkspace = (fn, label) => () => tenancy.forEachTenant(fn, { feature: "attendance", label: `attendance ${label}` }).catch(logCron(label));
  cron.schedule("* * * * *", perWorkspace(sendShiftEndReminders, "reminder"), { timezone: envCfg.timezone });
  // hourly: each workspace's own midnight passes at a different time (both steps are safe to repeat)
  cron.schedule("1 * * * *", perWorkspace(() => markForgottenLogouts().then(notifyAbsent), "absent job"), { timezone: envCfg.timezone });
  perWorkspace(() => markForgottenLogouts().then(notifyAbsent), "catch-up")(); // waits until the database is ready

  async function loadHolidays(month) {
    const list = await EmployeeHoliday.find({ date: { $gte: `${month}-01`, $lte: `${month}-31` } }).lean();
    return new Map(list.map((h) => [h.date, h.name || "Holiday"]));
  }

  // --- Monthly PDF report ------------------------------------------------------
  async function buildReportPdf(employee, month) {
    const holidays = await loadHolidays(month);
    const records = await EmployeeAttendance.find({
      employeeId: employee._id,
      date: { $gte: `${month}-01`, $lte: `${month}-31` },
    }).lean();
    return buildAttendancePdf(employee, buildMonthSummary(employee, records, month, holidays));
  }

  const reportFilename = (employee, month) =>
    `Attendance_${String(employee.username || "employee").replace(/[^\w-]+/g, "_")}_${month}.pdf`;

  // Sends `month`'s report to every tracked employee (or just `employeeId`) on
  // WhatsApp. Employees already sent this month are skipped unless `force`, so
  // this is safe to run repeatedly (a failed send is simply retried next run).
  async function sendMonthlyReports(month, { employeeId, force = false } = {}) {
    const base = (tenv.ATTENDANCE_PUBLIC_URL || tenv.PUBLIC_URL || "").replace(/\/+$/, "");
    if (!base || !waClient.isConfigured()) throw new Error("ATTENDANCE_PUBLIC_URL (or PUBLIC_URL) and WhatsApp credentials must be set to send reports");
    const template = tenv.ATTENDANCE_REPORT_TEMPLATE;

    await markForgottenLogouts();
    const employees = await User.find(employeeId ? { _id: employeeId, ...TRACKED } : TRACKED).sort({ username: 1 }).lean();
    const result = { month, sent: 0, skipped: 0, failed: [] };

    for (const e of employees) {
      try {
        const joined = e.attendanceStart || istDate(e._id.getTimestamp());
        if (joined > `${month}-31`) { result.skipped++; continue; } // joined after that month
        if (!force && (await ReportLog.exists({ employeeId: e._id, month }))) { result.skipped++; continue; }
        const to = cleanIndianMobileNumber(e.userNumber);
        if (!to) throw new Error("no mobile number");

        const token = crypto.randomBytes(24).toString("hex");
        await ReportFile.create({ token, employeeId: e._id, month, expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) });
        const link = `${base}/attendance/report-file/${token}.pdf`;
        const filename = reportFilename(e, month);
        const caption = `Hi ${e.username}, here is your attendance report for ${monthLabel(month)}.`;
        try {
          await waClient.sendDocument(to, link, filename, caption);
        } catch (sendErr) {
          // 24h window closed -> fall back to the approved template (needs a DOCUMENT header)
          if (sendErr.code === 131047 && template) {
            await waClient.sendTemplate(to, template, tenv.ATTENDANCE_REPORT_TEMPLATE_LANG || "en", [
              { type: "header", parameters: [{ type: "document", document: { link, filename } }] },
              { type: "body", parameters: [{ type: "text", text: e.username }, { type: "text", text: monthLabel(month) }] },
            ]);
          } else throw sendErr;
        }
        await ReportLog.updateOne({ employeeId: e._id, month }, { $set: { sentAt: new Date() } }, { upsert: true });
        result.sent++;
      } catch (err) {
        console.error(`❌ attendance report for ${e.username} (${month}) failed:`, err.message);
        result.failed.push({ username: e.username, error: err.message });
      }
    }
    console.log(`📎 attendance reports ${month}: ${result.sent} sent, ${result.skipped} skipped, ${result.failed.length} failed`);
    return result;
  }

  // 10:00 AM IST on the 7th sends last month's report. The 8th and 9th re-run
  // the same job: it only retries employees whose send failed (ReportLog guards
  // against duplicates), and the startup catch-up covers a server that was down.
  const runMonthlyReports = () => sendMonthlyReports(prevMonth(istDate()));
  // hourly check, run on the 7th–9th from 10:00 in each workspace's own timezone (ReportLog prevents duplicates)
  const monthlyDue = () => { const day = Number(istDate().slice(8)); return day >= 7 && day <= 9 && istMinutesOfDay(new Date()) >= 10 * 60; };
  cron.schedule("5 * * * *", perWorkspace(() => (monthlyDue() ? runMonthlyReports() : null), "monthly report"), { timezone: envCfg.timezone });
  perWorkspace(() => (monthlyDue() ? runMonthlyReports() : null), "monthly report catch-up")();

  async function findEmployeeByNumber(from) {
    const target = cleanIndianMobileNumber(from);
    if (!target) return null;
    const employees = await User.find(TRACKED).lean();
    return employees.find((e) => cleanIndianMobileNumber(e.userNumber) === target) || null;
  }

  // The WhatsApp webhook (services/inbound.js) forwards a "login"/"logout" message here.
  app.post("/attendance/whatsapp-command", async (req, res) => {
    try {
      const secret = tenv.ATTENDANCE_SECRET;
      if (secret && req.headers["x-attendance-secret"] !== secret) {
        return res.status(401).json({ handled: false });
      }
      const { from } = req.body || {};
      const command = String(req.body?.command || "").toLowerCase();
      if (!from || !["login", "logout"].includes(command)) return res.json({ handled: false });

      const employee = await findEmployeeByNumber(from);
      if (!employee) return res.json({ handled: false }); // not an employee: normal chat

      const reply = (text) => sendWhatsAppText(employee.userNumber || from, text);
      const now = new Date();
      const date = istDate(now);
      await markForgottenLogouts();
      const existing = await EmployeeAttendance.findOne({ employeeId: employee._id, date });

      if (command === "login") {
        if (existing?.loginTime) {
          await reply(`Hi ${employee.username}, you are already logged in today at ${fmtTime(existing.loginTime)}.`);
          return res.json({ handled: true });
        }
        const base = (tenv.ATTENDANCE_PUBLIC_URL || tenv.PUBLIC_URL || "").replace(/\/+$/, "");
        if (!base) {
          console.error("❌ ATTENDANCE_PUBLIC_URL not set — cannot build login link");
          await reply("Login is not available right now. Please contact the admin.");
          return res.json({ handled: true });
        }
        const token = crypto.randomBytes(24).toString("hex");
        await AttendanceToken.create({ token, employeeId: employee._id, expiresAt: new Date(Date.now() + TOKEN_TTL_MS) });
        await reply(
          `Hi ${employee.username}, tap the link below to confirm your login.\n` +
            `You must be *at the office*, and please *allow location access* when your phone asks.\n\n${base}/attendance/verify/${token}\n\n` +
            `_The link is valid for 10 minutes._`
        );
        return res.json({ handled: true });
      }

      // logout
      if (!existing?.loginTime) {
        await reply(`Hi ${employee.username}, you haven't logged in today, so there is nothing to log out from.`);
        return res.json({ handled: true });
      }
      if (existing.logoutTime) {
        await reply(
          `Hi ${employee.username}, you already logged out today at ${fmtTime(existing.logoutTime)}` +
            ` — worked ${fmtDuration(existing.workedMinutes)}.`
        );
        return res.json({ handled: true });
      }
      // Like login, logout is only recorded once the employee opens a one-time
      // link and their phone's GPS shows they are at the office.
      const base = (tenv.ATTENDANCE_PUBLIC_URL || tenv.PUBLIC_URL || "").replace(/\/+$/, "");
      if (!base) {
        console.error("❌ ATTENDANCE_PUBLIC_URL not set — cannot build logout link");
        await reply("Logout is not available right now. Please contact the admin.");
        return res.json({ handled: true });
      }
      const token = crypto.randomBytes(24).toString("hex");
      await AttendanceToken.create({ token, employeeId: employee._id, purpose: "logout", expiresAt: new Date(Date.now() + TOKEN_TTL_MS) });
      await reply(
        `Hi ${employee.username}, tap the link below to confirm your logout.\n` +
          `You must be *at the office*, and please *allow location access* when your phone asks.\n\n${base}/attendance/verify/${token}\n\n` +
          `_The link is valid for 10 minutes._`
      );
      return res.json({ handled: true });
    } catch (err) {
      console.error("❌ /attendance/whatsapp-command error:", err.message);
      res.status(500).json({ handled: false });
    }
  });

  // The page opened from the WhatsApp link. It renders a shell and the page's
  // script then POSTs to the same URL, so link-preview crawlers (which only
  // GET and don't run JS) can't burn the token.
  app.get("/attendance/verify/:token", async (req, res) => {
    res.set("Cache-Control", "no-store");
    // Read-only lookup (does not use up the token) so the page can word its hints for login vs logout.
    const tok = await AttendanceToken.findOne({ token: req.params.token }).select("purpose").lean().catch(() => null);
    res.send(resultPage({ ok: true, title: "Verifying…", message: "Checking your location, please wait.", token: true, purpose: tok?.purpose || "login" }));
  });

  app.post("/attendance/verify/:token", async (req, res) => {
    const fail = (title, message) => res.json({ ok: false, title, message });
    try {
      const tok = await AttendanceToken.findOne({ token: req.params.token });
      if (!tok || tok.usedAt || tok.expiresAt < new Date()) {
        return fail("Link expired", `Send "${tok?.purpose || "login"}" again on WhatsApp to get a new link.`);
      }
      const isLogout = tok.purpose === "logout";
      const action = isLogout ? "logout" : "login";
      const ip = clientIp(req);
      // Prefer the query string (reverse proxies sometimes drop the POST body),
      // fall back to the JSON body.
      const pick = (k) => (req.query?.[k] != null && req.query[k] !== "" ? req.query[k] : req.body?.[k]);
      // null/""/missing must stay NaN: Number(null) is 0, which would read as GPS 0,0.
      const num = (k) => {
        const v = pick(k);
        return v == null || v === "" ? NaN : Number(v);
      };
      const lat = num("lat");
      const lng = num("lng");
      const accuracy = num("accuracy");
      const geoError = pick("geoError");
      const geo = checkOfficeLocation(lat, lng, accuracy);
      if (geo.ok === null) {
        console.error(`❌ OFFICE_LAT/OFFICE_LNG not set — attendance ${action} is disabled`);
        return fail("Not available", "Office location is not configured. Please contact the admin.");
      }
      if (!geo.ok) {
        // A phone that itself says it is only sure to within >100 m (cell-tower / IP
        // based estimate, or no GPS lock yet) cannot prove where it is, so say that
        // instead of a misleading "too far".
        const weakSignal = Number.isFinite(geo.distance) && Number.isFinite(accuracy) && accuracy > 100;
        const reason = Number.isFinite(geo.distance)
          ? `${Math.round(geo.distance)}m from office (allowed ${Math.round(geo.allowance)}m) — phone reported ${lat.toFixed(6)},${lng.toFixed(6)} ±${Number.isFinite(accuracy) ? Math.round(accuracy) : "?"}m${weakSignal ? " [weak signal]" : ""}`
          : `no location received${geoError ? ` (device error: ${geoError})` : " (empty request — a proxy in front may be dropping the query/body)"}`;
        console.log(`Attendance ${action} rejected: ${reason} [ip ${ip}]`);
        if (weakSignal) {
          return fail("Weak location signal", `Your phone could only locate you to within ${Math.round(accuracy)} m, which isn't precise enough. Turn on GPS / high-accuracy location, step near a window, and tap the link again.`);
        }
        return Number.isFinite(geo.distance)
          ? fail("Too far from office", `You appear to be about ${Math.round(geo.distance)} m from the office (GPS accuracy ±${Number.isFinite(accuracy) ? Math.round(accuracy) : "?"} m). Please come to the office and tap the link again.`)
          : fail("Location needed", "We couldn't read your location. Turn on your phone's GPS, allow location access, and tap the link again.");
      }

      const employee = await User.findById(tok.employeeId).lean();
      if (!employee || !(employee.role === "employee" || employee.attendanceEnabled)) return fail("Not found", "Employee account not found.");

      const now = new Date();
      const date = istDate(now);
      const existing = await EmployeeAttendance.findOne({ employeeId: employee._id, date });

      if (isLogout) {
        if (!existing?.loginTime) return fail("Not logged in", "You haven't logged in today, so there is nothing to log out from.");
        if (existing.logoutTime) {
          tok.usedAt = now;
          await tok.save();
          return res.json({ ok: true, title: "Already logged out", message: `You logged out today at ${fmtTime(existing.logoutTime)}.` });
        }
        existing.logoutTime = now;
        existing.workedMinutes = Math.max(0, Math.round((now - existing.loginTime) / 60000));
        existing.logoutIp = ip;
        existing.logoutLat = Number.isFinite(lat) ? lat : null;
        existing.logoutLng = Number.isFinite(lng) ? lng : null;
        existing.logoutAccuracy = Number.isFinite(accuracy) ? accuracy : null;
        await existing.save();
        tok.usedAt = now;
        await tok.save();

        sendWhatsAppText(
          employee.userNumber,
          `Goodbye ${employee.username}! 👋\n` +
            `Login: ${fmtTime(existing.loginTime)}\nLogout: ${fmtTime(now)}\n` +
            `*Total worked: ${fmtDuration(existing.workedMinutes)}*\n` +
            (existing.lateMinutes > 0 ? `Late by: ${fmtDuration(existing.lateMinutes)}` : `On time today ✅`)
        );
        return res.json({
          ok: true,
          title: "Logout recorded ✅",
          message: `Logged out at ${fmtTime(now)}. Total worked: ${fmtDuration(existing.workedMinutes)}.`,
        });
      }

      if (existing?.loginTime) {
        tok.usedAt = now;
        await tok.save();
        return res.json({ ok: true, title: "Already logged in", message: `You logged in today at ${fmtTime(existing.loginTime)}.` });
      }

      const shiftMin = shiftToMinutes(employee.shiftStart);
      const lateMinutes = shiftMin == null ? 0 : Math.max(0, istMinutesOfDay(now) - shiftMin);
      await EmployeeAttendance.findOneAndUpdate(
        { employeeId: employee._id, date },
        {
          $set: {
            userNumber: employee.userNumber,
            username: employee.username,
            status: "present",
            loginTime: now,
            logoutTime: null,
            workedMinutes: null,
            shiftStart: employee.shiftStart || "",
            lateMinutes,
            loginIp: ip,
            loginLat: Number.isFinite(lat) ? lat : null,
            loginLng: Number.isFinite(lng) ? lng : null,
            loginAccuracy: Number.isFinite(accuracy) ? accuracy : null,
            source: "whatsapp",
            autoClosed: false,
          },
        },
        { upsert: true, new: true }
      );
      tok.usedAt = now;
      await tok.save();

      sendWhatsAppText(
        employee.userNumber,
        `✅ Logged in at ${fmtTime(now)}.\n` +
          (lateMinutes > 0 ? `You are late by ${fmtDuration(lateMinutes)} (shift starts ${employee.shiftStart}).` : `You are on time. Have a great day!`) +
          `\nSend *logout* when you leave${employee.shiftEnd ? ` (shift ends ${fmtShiftLabel(employee.shiftEnd)})` : ""}. A day without logout is marked absent.`
      );
      return res.json({
        ok: true,
        title: "Login recorded ✅",
        message: `Logged in at ${fmtTime(now)}. ${lateMinutes > 0 ? `Late by ${fmtDuration(lateMinutes)}.` : "You are on time."}`,
      });
    } catch (err) {
      console.error("❌ /attendance/verify error:", err.message);
      return fail("Something went wrong", "Please try again.");
    }
  });

  // --- Admin: overview of every employee for a month ---------------------
  app.get("/attendance/overview", auth, adminOnly, async (req, res) => {
    try {
      await markForgottenLogouts();
      const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : istDate().slice(0, 7);
      const holidays = await loadHolidays(month);
      const employees = await User.find(TRACKED).sort({ username: 1 }).lean();
      const records = await EmployeeAttendance.find({
        employeeId: { $in: employees.map((e) => e._id) },
        date: { $gte: `${month}-01`, $lte: `${month}-31` },
      }).lean();
      const today = istDate();
      const rows = employees.map((e) => {
        const mine = records.filter((r) => String(r.employeeId) === String(e._id));
        const { totals } = buildMonthSummary(e, mine, month, holidays);
        const t = mine.find((r) => r.date === today);
        return {
          ...publicEmployee(e),
          totals,
          today: t ? { status: t.status, loginTime: t.loginTime, logoutTime: t.logoutTime, lateMinutes: t.lateMinutes } : null,
        };
      });
      res.json({ success: true, month, employees: rows });
    } catch (err) {
      console.error("❌ /attendance/overview error:", err.message);
      res.status(500).json({ success: false, message: "Failed to load attendance" });
    }
  });

  // --- Admin: one employee's month ------------------------------------------
  app.get("/attendance/employee/:id", auth, adminOnly, async (req, res) => {
    try {
      await markForgottenLogouts();
      const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : istDate().slice(0, 7);
      const holidays = await loadHolidays(month);
      const employee = await User.findOne({ _id: req.params.id, ...TRACKED }).lean();
      if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
      const records = await EmployeeAttendance.find({
        employeeId: employee._id,
        date: { $gte: `${month}-01`, $lte: `${month}-31` },
      }).lean();
      res.json({ success: true, employee: publicEmployee(employee), ...buildMonthSummary(employee, records, month, holidays) });
    } catch (err) {
      console.error("❌ /attendance/employee error:", err.message);
      res.status(500).json({ success: false, message: "Failed to load employee attendance" });
    }
  });

  // --- Admin: download one employee's monthly report as PDF -------------------
  app.get("/attendance/employee/:id/report.pdf", auth, adminOnly, async (req, res) => {
    try {
      await markForgottenLogouts();
      const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : istDate().slice(0, 7);
      const employee = await User.findOne({ _id: req.params.id, ...TRACKED }).lean();
      if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
      const pdf = await buildReportPdf(employee, month);
      res.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${reportFilename(employee, month)}"`,
        "Content-Length": pdf.length,
      });
      res.send(pdf);
    } catch (err) {
      console.error("❌ /attendance report.pdf error:", err.message);
      res.status(500).json({ success: false, message: "Failed to generate report" });
    }
  });

  // --- Admin: send reports now (default: last month, everyone not yet sent) ----
  // Body (all optional): { month: "YYYY-MM", employeeId, force }
  app.post("/attendance/reports/send", auth, adminOnly, async (req, res) => {
    try {
      const { month, employeeId, force } = req.body || {};
      const target = /^\d{4}-\d{2}$/.test(month || "") ? month : prevMonth(istDate());
      res.json({ success: true, ...(await sendMonthlyReports(target, { employeeId, force: !!force })) });
    } catch (err) {
      console.error("❌ /attendance/reports/send error:", err.message);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // --- Public: the link WhatsApp downloads the PDF from ------------------------
  // The random token is the credential; it expires after 3 days.
  app.get("/attendance/report-file/:token.pdf", async (req, res) => {
    try {
      const file = await ReportFile.findOne({ token: req.params.token });
      if (!file || file.expiresAt < new Date()) return res.status(404).send("Link expired");
      const employee = await User.findOne({ _id: file.employeeId, ...TRACKED }).lean();
      if (!employee) return res.status(404).send("Not found");
      await markForgottenLogouts();
      const pdf = await buildReportPdf(employee, file.month);
      res.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${reportFilename(employee, file.month)}"`,
        "Content-Length": pdf.length,
        "Cache-Control": "no-store",
      });
      res.send(pdf);
    } catch (err) {
      console.error("❌ /attendance/report-file error:", err.message);
      res.status(500).send("Failed to generate report");
    }
  });

  // --- Admin: manually correct a day (forgotten logout, holiday, leave) ------
  app.put("/attendance/employee/:id/day", auth, adminOnly, async (req, res) => {
    try {
      const { date, status, loginTime, logoutTime } = req.body || {};
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return res.status(400).json({ success: false, message: "Valid date required" });
      if (!["present", "leave", "holiday", "absent"].includes(status)) return res.status(400).json({ success: false, message: "Invalid status" });
      const employee = await User.findOne({ _id: req.params.id, ...TRACKED }).lean();
      if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

      const set = { userNumber: employee.userNumber, username: employee.username, status, source: "manual", autoClosed: false, shiftStart: employee.shiftStart || "" };
      if (status === "present") {
        if (shiftToMinutes(loginTime) == null) return res.status(400).json({ success: false, message: "Login time (HH:mm) required" });
        const login = istToDate(date, loginTime);
        const logout = shiftToMinutes(logoutTime) != null ? istToDate(date, logoutTime) : null;
        if (logout && logout <= login) return res.status(400).json({ success: false, message: "Logout must be after login" });
        const shiftMin = shiftToMinutes(employee.shiftStart);
        set.loginTime = login;
        set.logoutTime = logout;
        set.lateMinutes = shiftMin == null ? 0 : Math.max(0, shiftToMinutes(loginTime) - shiftMin);
        set.workedMinutes = logout ? Math.round((logout - login) / 60000) : null;
      } else {
        Object.assign(set, { loginTime: null, logoutTime: null, lateMinutes: 0, workedMinutes: null });
      }
      await EmployeeAttendance.findOneAndUpdate({ employeeId: employee._id, date }, { $set: set }, { upsert: true });
      res.json({ success: true });
    } catch (err) {
      console.error("❌ /attendance day update error:", err.message);
      res.status(500).json({ success: false, message: "Failed to update attendance" });
    }
  });

  // --- Admin: company holidays (apply to every employee) ----------------------
  app.get("/attendance/holidays", auth, adminOnly, async (req, res) => {
    try {
      const year = /^\d{4}$/.test(req.query.year || "") ? req.query.year : istDate().slice(0, 4);
      const holidays = await EmployeeHoliday.find({ date: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } })
        .sort({ date: 1 })
        .lean();
      res.json({ success: true, holidays });
    } catch (err) {
      res.status(500).json({ success: false, message: "Failed to load holidays" });
    }
  });

  app.post("/attendance/holidays", auth, adminOnly, async (req, res) => {
    try {
      const { date, name } = req.body || {};
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return res.status(400).json({ success: false, message: "Valid date required" });
      await EmployeeHoliday.findOneAndUpdate({ date }, { $set: { name: (name || "Holiday").toString().trim().slice(0, 80) || "Holiday" } }, { upsert: true });
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: "Failed to save holiday" });
    }
  });

  app.delete("/attendance/holidays/:date", auth, adminOnly, async (req, res) => {
    try {
      await EmployeeHoliday.deleteOne({ date: req.params.date });
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: "Failed to delete holiday" });
    }
  });

  // Remove a manual/recorded entry so the day falls back to the computed state.
  app.delete("/attendance/employee/:id/day/:date", auth, adminOnly, async (req, res) => {
    try {
      await EmployeeAttendance.deleteOne({ employeeId: req.params.id, date: req.params.date });
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, message: "Failed to delete entry" });
    }
  });
}

module.exports = { registerAttendanceRoutes, EmployeeAttendance };
