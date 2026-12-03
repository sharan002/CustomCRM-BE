const env = require("./config/env");
const express = require("express");
const http = require("http");
const cors = require("cors");
const compression = require("compression");
const cookieParser = require("cookie-parser");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { Server: SocketServer } = require("socket.io");

// ── Fail fast on unsafe configuration ───────────────────────────────────────
if (!env.mongoUri) { console.error("❌ MONGO_URI is not set. Copy .env.example to .env and fill it in."); process.exit(1); }
if (!env.jwtSecret || env.jwtSecret.length < 16 || /change-me/i.test(env.jwtSecret)) {
  if (env.isProd) { console.error("❌ JWT_SECRET must be a long random string in production."); process.exit(1); }
  console.warn("⚠️  JWT_SECRET is weak/unset — fine for local development only.");
  if (!env.jwtSecret) env.jwtSecret = "dev-only-insecure-secret";
}

const { GroupMessage, User } = require("./models");
const realtime = require("./services/realtime");
const { auth, requireAdmin } = require("./middleware/auth");
const wa = require("./integrations/whatsapp");

const app = express();
const server = http.createServer(app);
app.set("trust proxy", 1);

// ── Middleware ──────────────────────────────────────────────────────────────
const allowAll = env.corsOrigins.includes("*");
const corsOptions = {
  origin: allowAll ? true : env.corsOrigins,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-api-key"],
  credentials: !allowAll,
};
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));
app.use(compression());
app.use(cookieParser());
// rawBody is kept for Meta webhook signature verification
app.use(express.json({ limit: "5mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));

app.get("/health", (req, res) => res.json({ ok: true, db: mongoose.connection.readyState === 1, ai: env.hasOpenAI, whatsapp: wa.isConfigured(), time: new Date() }));

// ── Routes ──────────────────────────────────────────────────────────────────
app.use(require("./routes/auth"));
app.use(require("./routes/staff"));
app.use(require("./routes/settings"));
app.use(require("./routes/leads"));
app.use(require("./routes/revenue"));
app.use(require("./routes/reports"));
app.use(require("./routes/ai"));
app.use(require("./routes/chat"));
app.use(require("./routes/messaging"));
app.use(require("./routes/webhooks"));

// Connected apps (credentials come from .env only)
app.use("/whatsapp/templates", auth, require("./routes/whatsappTemplates"));
app.use("/whatsapp", auth, require("./routes/whatsappAccount"));
app.use(require("./routes/whatsappBilling"));
app.use("/internal/whatsapp/events", require("./routes/whatsappEvents")); // shared-secret protected (WA_EVENTS_SECRET)
require("./modules/ctwaAds").registerCtwaRoutes(app, auth, requireAdmin, {
  Lead: require("./models").Lead,
  getWonStageKeys: async () => require("./services/settings").stageKeysOfType(await require("./services/settings").getSettings(), "won"),
});

// Employees (attendance) & HR portal
require("./modules/Attendance").registerAttendanceRoutes(app, auth, {
  sendWhatsAppText: (to, text) => wa.sendText(to, text).catch((e) => console.error("attendance WhatsApp failed:", e.message)),
  cleanIndianMobileNumber: (n) => require("./services/phone").normalizePhone(n),
});
require("./modules/Hrportal").registerHrPortalRoutes(app, auth);

app.use((req, res) => res.status(404).json({ success: false, message: "Not found" }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  res.status(err.status || 500).json({ success: false, message: env.isProd ? "Server error" : err.message });
});

// ── Realtime (team chat + notifications) ────────────────────────────────────
const io = new SocketServer(server, { cors: { origin: allowAll ? true : env.corsOrigins, methods: ["GET", "POST"], credentials: !allowAll } });
realtime.setIo(io);
io.use((socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth?.token || "", env.jwtSecret);
    socket.user = payload;
    next();
  } catch { next(new Error("Unauthorized")); }
});
io.on("connection", (socket) => {
  const { username, role } = socket.user;
  socket.join("crm-group");
  socket.join(`user:${username}`);
  socket.join(`role:${role}`);
  socket.on("send_message", async ({ message }) => {
    const text = String(message || "").trim().slice(0, 2000);
    if (!text) return;
    try {
      const msg = await GroupMessage.create({ sender: username, message: text });
      io.to("crm-group").emit("new_message", { _id: msg._id, sender: msg.sender, message: msg.message, timestamp: msg.timestamp });
    } catch (e) { console.error("group chat save failed:", e.message); }
  });
});

// ── Boot ────────────────────────────────────────────────────────────────────
mongoose.set("strictQuery", false);
process.on("unhandledRejection", (r) => console.error("⚠️ Unhandled rejection:", r?.message || r));

// Node's built-in resolver (c-ares) can refuse SRV lookups behind some Windows/ISP/VPN DNS setups
// ("querySrv ECONNREFUSED"). For mongodb+srv:// URIs, use public resolvers (override via DNS_SERVERS).
if (/^mongodb\+srv:/i.test(env.mongoUri)) {
  const servers = (process.env.DNS_SERVERS || "8.8.8.8,1.1.1.1").split(",").map((s) => s.trim()).filter(Boolean);
  try { require("dns").setServers(servers); } catch (e) { console.warn("⚠️ Could not set DNS servers:", e.message); }
}

mongoose.connect(env.mongoUri, { serverSelectionTimeoutMS: 30000 })
  .then(async () => {
    console.log("✅ Connected to MongoDB");
    await require("./scripts/seed").bootstrap();
    require("./jobs").start();
    server.listen(env.port, () => console.log(`🚀 Generic CRM API on http://localhost:${env.port}  (AI: ${env.hasOpenAI ? "on" : "off"}, WhatsApp: ${wa.isConfigured() ? "on" : "off"})`));
  })
  .catch((e) => { console.error("❌ MongoDB connection failed:", e.message); process.exit(1); });
