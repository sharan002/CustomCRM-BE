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
// No MONGO_URI at all = a brand-new installation: start in first-run setup mode (the browser wizard asks for the
// database, generates strong secrets and creates the admin). Everything else keeps failing fast as before.
const freshInstall = !env.mongoUri;
if (!env.jwtSecret || env.jwtSecret.length < 16 || /change-me/i.test(env.jwtSecret)) {
  if (freshInstall) {
    // the wizard replaces this with a persisted strong secret before anyone can sign in
    if (!env.jwtSecret) env.jwtSecret = require("crypto").randomBytes(32).toString("hex");
  } else {
    if (env.isProd) { console.error("❌ JWT_SECRET must be a long random string in production."); process.exit(1); }
    console.warn("⚠️  JWT_SECRET is weak/unset — fine for local development only.");
    if (!env.jwtSecret) env.jwtSecret = "dev-only-insecure-secret";
  }
}

const { GroupMessage, User } = require("./models");
const setup = require("./services/setup");
const boot = require("./services/boot");
const realtime = require("./services/realtime");
const { auth, requireAdmin } = require("./middleware/auth");
const { tenantContext } = require("./middleware/tenant");
const tenancy = require("./services/tenancy");
const wa = require("./integrations/whatsapp");

const app = express();
const server = http.createServer(app);
app.set("trust proxy", 1);

// ── Middleware ──────────────────────────────────────────────────────────────
// Evaluated per request so allowed origins can be changed live from Settings → Connectors.
const corsDelegate = (req, cb) => {
  const allowAll = env.corsOrigins.includes("*");
  cb(null, {
    // While the first-run wizard is open the front-end's address is not known yet, so it is accepted from anywhere
    // (the setup endpoints are protected by the setup code instead); the wizard then saves it to the allowed list.
    origin: allowAll || !setup.isReady() ? true : env.corsOrigins,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-api-key"],
    credentials: !allowAll,
  });
};
app.use(cors(corsDelegate));
app.options("*", cors(corsDelegate));
app.use(compression());
app.use(cookieParser());
// rawBody is kept for Meta webhook signature verification
app.use(express.json({ limit: "5mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));

app.get("/health", (req, res) => res.json({ ok: true, db: mongoose.connection.readyState === 1, setup: setup.phase(), time: new Date() }));

// ── Routes ──────────────────────────────────────────────────────────────────
app.use(setup.gate);                        // until the first-run wizard is finished only /health and /setup/* answer
app.use(require("./routes/setup"));
// SaaS control plane (no workspace context): admin panel API + public sign-up / password reset
app.use(require("./routes/platform"));
app.use(require("./routes/saas"));
// Shared endpoints on the platform domain (one webhook URL / lead API for all workspaces; routed by id / key)
app.use(require("./routes/sharedWebhooks"));
// AI Studio worker API (shared secret; the worker is not a workspace user)
app.use(require("./routes/studio").internal);
// Everything below runs inside ONE workspace's context (its own database, connectors and socket rooms).
app.use(tenantContext);
app.use(require("./routes/saas").account);
app.use(require("./routes/auth"));
app.use(require("./routes/staff"));
app.use(require("./routes/settings"));
app.use("/connectors", auth, requireAdmin, require("./routes/connectors")); // paste API keys / DB URL / office location in the UI
app.use(require("./routes/leads"));
app.use(require("./routes/revenue"));
app.use(require("./routes/reports"));
app.use(require("./routes/ai"));
app.use(require("./routes/aiCustomize"));   // onboarding questions + "Customize with AI" (configuration only, admin only)
app.use(require("./routes/modules"));       // records of custom modules (Patients, Properties, …)
app.use(require("./routes/studio").router); // AI Studio requests / publish (plan feature "studio")
app.use(require("./routes/extensions"));    // data store used by published AI Studio pages
app.use(require("./routes/chat"));
app.use(require("./routes/messaging"));
app.use(require("./routes/webhooks"));
app.use(require("./routes/whatsappConnect")); // one-click WhatsApp (Meta Embedded Signup)
app.use(require("./routes/metaConnect"));     // one-click Meta Ads / Lead Ads / Pixel (Facebook Login)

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
const io = new SocketServer(server, { cors: {
  origin: (origin, cb) => cb(null, !origin || env.corsOrigins.includes("*") || env.corsOrigins.includes(origin)),
  methods: ["GET", "POST"], credentials: !env.corsOrigins.includes("*"),
} });
realtime.setIo(io);
app.set("io", realtime.scoped); // routes that emit through req.app.get("io") only reach their own workspace
io.use(async (socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth?.token || "", env.jwtSecret);
    if (payload.scope === "platform") return next(new Error("Unauthorized"));
    // SaaS: the socket belongs to the workspace in its token (tokens from before SaaS mode → the main workspace)
    const tenant = !tenancy.isReady() ? null : payload.tid ? await tenancy.getTenant({ id: payload.tid }) : tenancy.legacyTenant();
    if (!tenant || tenant.status !== "active") return next(new Error("Unauthorized"));
    socket.user = payload;
    socket.tenant = tenant;
    next();
  } catch { next(new Error("Unauthorized")); }
});
io.on("connection", (socket) => {
  const { username, role } = socket.user;
  const room = (s) => `t:${socket.tenant.id}${s ? `:${s}` : ""}`;
  socket.join(room(""));
  socket.join(room("crm-group"));
  socket.join(room(`user:${username}`));
  socket.join(room(`role:${role}`));
  socket.on("send_message", async ({ message }) => {
    const text = String(message || "").trim().slice(0, 2000);
    if (!text) return;
    try {
      await tenancy.runAs(socket.tenant, async () => {
        const msg = await GroupMessage.create({ sender: username, message: text });
        io.to(room("crm-group")).emit("new_message", { _id: msg._id, sender: msg.sender, message: msg.message, timestamp: msg.timestamp });
      });
    } catch (e) { console.error("group chat save failed:", e.message); }
  });
});

// ── Boot ────────────────────────────────────────────────────────────────────
process.on("unhandledRejection", (r) => console.error("⚠️ Unhandled rejection:", r?.message || r));

if (freshInstall) {
  // First run: listen right away so the browser wizard can ask for the database; the rest starts once it is connected.
  setup.setPhase("needs-db");
  server.listen(env.port, () => setup.announce(env.port));
} else {
  boot.connect()
    .then(async () => {
      console.log("✅ Connected to MongoDB");
      await boot.startServices();
      // No admin yet (and none to create from ADMIN_* in .env) → the wizard creates it.
      // ready once the platform has an owner (or this database already holds a CRM); otherwise the wizard creates one
      const hasOwner = !!tenancy.legacyTenant() || !!(await require("./models/platform").PlatformAdmin().exists({}));
      setup.setPhase(hasOwner ? "ready" : "needs-admin");
      server.listen(env.port, () => {
        console.log(`🚀 CRM SaaS API on http://localhost:${env.port}  (public URL: ${tenancy.platform().publicUrl || "not set"})`);
        if (!setup.isReady()) setup.announce(env.port);
      });
    })
    .catch((e) => { console.error("❌ MongoDB connection failed:", e.message); process.exit(1); });
}
