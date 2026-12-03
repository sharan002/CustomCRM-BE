const router = require("express").Router();
const { GroupMessage } = require("../models");
const { auth } = require("../middleware/auth");

router.get("/group-chat/messages", auth, async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 300);
  const q = req.query.before ? { timestamp: { $lt: new Date(req.query.before) } } : {};
  const messages = await GroupMessage.find(q).sort({ timestamp: -1 }).limit(limit).lean();
  res.json({ success: true, messages: messages.reverse() });
});

module.exports = router;
