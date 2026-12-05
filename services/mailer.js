// Outgoing email (welcome, email verification, password reset) for the SaaS platform.
// SMTP settings come from the admin panel (Platform → Settings → Email), falling back to SMTP_* in .env.
// Without SMTP the platform still works — emails are skipped and the link is printed in the server log instead.
const nodemailer = require("nodemailer");
const tenancy = require("./tenancy");

let cached = { sig: "", transport: null };

async function smtpConfig() {
  const ps = await tenancy.platformSettings();
  const s = ps.smtp || {};
  let pass = s.pass || "";
  if (pass) { try { pass = require("./connectors").decrypt(pass); } catch { pass = ""; } }
  const cfg = {
    host: s.host || process.env.SMTP_HOST || "",
    port: Number(s.port || process.env.SMTP_PORT || 587),
    secure: s.host ? !!s.secure : /^(1|true|yes)$/i.test(process.env.SMTP_SECURE || ""),
    user: s.host ? s.user || "" : process.env.SMTP_USER || "",
    pass: s.host ? pass : process.env.SMTP_PASS || "",
    from: s.from || process.env.SMTP_FROM || "",
  };
  return { ...cfg, configured: !!(cfg.host && cfg.from) };
}

async function transport() {
  const c = await smtpConfig();
  if (!c.configured) return { c, t: null };
  const sig = JSON.stringify([c.host, c.port, c.secure, c.user, c.pass]);
  if (cached.sig !== sig) {
    cached = { sig, transport: nodemailer.createTransport({ host: c.host, port: c.port, secure: c.secure, auth: c.user ? { user: c.user, pass: c.pass } : undefined }) };
  }
  return { c, t: cached.transport };
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

function layout({ platformName, title, body, button, link, footer }) {
  return `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Inter,Segoe UI,Arial,sans-serif;color:#0f172a">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 12px"><tr><td align="center">
<table width="100%" style="max-width:520px;background:#fff;border-radius:14px;border:1px solid #e2e8f0;padding:32px">
<tr><td style="font-weight:700;font-size:15px;color:#2563eb;padding-bottom:18px">${esc(platformName)}</td></tr>
<tr><td style="font-size:20px;font-weight:700;padding-bottom:10px">${esc(title)}</td></tr>
<tr><td style="font-size:14px;line-height:1.6;color:#334155">${body}</td></tr>
${button && link ? `<tr><td style="padding:24px 0"><a href="${esc(link)}" style="background:#2563eb;color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600;font-size:14px;display:inline-block">${esc(button)}</a></td></tr>
<tr><td style="font-size:12px;color:#64748b">If the button does not work, open this link:<br><span style="word-break:break-all">${esc(link)}</span></td></tr>` : ""}
${footer ? `<tr><td style="font-size:12px;color:#94a3b8;padding-top:22px">${esc(footer)}</td></tr>` : ""}
</table></td></tr></table></body></html>`;
}

// Sends an email; never throws (returns { sent, reason }).
async function send({ to, subject, title, body, button, link, footer, text }) {
  try {
    const ps = await tenancy.platformSettings();
    const { c, t } = await transport();
    if (!t) {
      console.log(`✉️  (SMTP not configured) Email to ${to}: ${subject}${link ? ` → ${link}` : ""}`);
      return { sent: false, reason: "SMTP is not configured" };
    }
    await t.sendMail({
      from: c.from, to, subject,
      text: text || `${title}\n\n${String(body).replace(/<[^>]+>/g, "")}${link ? `\n\n${link}` : ""}`,
      html: layout({ platformName: ps.platformName, title, body, button, link, footer }),
    });
    return { sent: true };
  } catch (e) {
    console.error(`✉️  Email to ${to} failed:`, e.message);
    return { sent: false, reason: e.message };
  }
}

async function verifyConnection() {
  const { t } = await transport();
  if (!t) return { ok: false, message: "SMTP host and From address are required." };
  try { await t.verify(); return { ok: true, message: "Connected to the SMTP server." }; }
  catch (e) { return { ok: false, message: e.message }; }
}

module.exports = { send, smtpConfig, verifyConnection, esc };
