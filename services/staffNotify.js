// Nudges staff: always an in-app socket event, plus a WhatsApp template when one is configured.
const { User } = require("../models");
const { getSettings } = require("./settings");
const realtime = require("./realtime");
const wa = require("../integrations/whatsapp");

async function nudge(username, { event, title, message }) {
  realtime.toUser(username, event, { title, message });
  const s = await getSettings();
  const tpl = s.notifications?.staffTemplate;
  if (tpl?.name && wa.isConfigured()) {
    const u = await User.findOne({ username }).select("userNumber").lean();
    if (u?.userNumber) {
      await wa.sendTemplate(u.userNumber, tpl.name, tpl.language || "en", [
        { type: "body", parameters: [{ type: "text", text: username }, { type: "text", text: message.slice(0, 200) }] },
      ]).catch((e) => console.error(`staff nudge to ${username} failed:`, e.message));
    }
  }
}

module.exports = { nudge };
