/**
 * Express application factory.
 *
 * Kept separate from server.js so integration tests can build the real app
 * (real routes, real middleware, real session store) without opening a port
 * or reading process-wide configuration at import time.
 */
const express = require("express");
const session = require("express-session");
const { MongoStore } = require("connect-mongo");
const mongoose = require("mongoose");
const cors = require("cors");
const path = require("node:path");
const fs = require("node:fs");
const requireAuth = require("./middlewares/requireAuth");
const requireRole = require("./middlewares/requireRole");
const { csrfAndOrigin, securityHeaders } = require("./middlewares/security");

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * @param {object} options
 * @param {string} options.sessionSecret  32+ character secret
 * @param {string[]} options.origins      allowed browser origins
 * @param {boolean} [options.production]  enables secure cookies
 * @param {boolean} [options.trustProxy]  trust exactly one reverse proxy
 * @param {string} [options.webDist]      optional built frontend to serve
 * @param {object} [options.sessionStore] custom store (defaults to MongoDB via the mongoose client)
 */
function createApp(options) {
  const { sessionSecret, origins = [], production = false, trustProxy = false, webDist } = options;
  if (!sessionSecret || sessionSecret.length < 32) throw new Error("SESSION_SECRET (32+ characters) is required");
  const allowed = new Set(origins);
  const app = express();
  if (trustProxy) app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(securityHeaders);
  app.use(cors({
    origin: (origin, cb) => cb(null, !origin || allowed.has(origin)),
    credentials: true,
    allowedHeaders: ["Content-Type", "X-Requested-With"]
  }));
  app.use(express.json({ limit: "100kb" }));
  app.use("/api", csrfAndOrigin(allowed, SAFE_METHODS));

  const store = options.sessionStore || MongoStore.create({
    client: mongoose.connection.getClient(),
    ttl: 8 * 60 * 60,
    touchAfter: 10 * 60
  });
  app.use(session({
    name: "ir.sid",
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    store,
    cookie: { httpOnly: true, secure: production, sameSite: "lax", maxAge: 8 * 60 * 60 * 1000 }
  }));

  app.get("/api/health", (req, res) => {
    const ok = mongoose.connection.readyState === 1;
    res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "unavailable" });
  });
  app.use("/api/auth", require("./routes/auth"));
  app.use("/api/bookings", require("./routes/booking"));
  app.use("/api/resources", require("./routes/resource"));
  app.use("/api/reallocation", require("./routes/reallocationRoutes"));
  app.use("/api/admin/analytics", requireAuth, requireRole("admin"), require("./routes/analytics"));
  app.use("/api/admin/stats", requireAuth, requireRole("admin"), require("./routes/stats"));
  app.use("/api/ai", requireAuth, require("./routes/ai"));
  app.use("/api", (req, res) => res.status(404).json({ message: "API route not found" }));

  const webDir = webDist && path.resolve(webDist);
  if (webDir && fs.existsSync(path.join(webDir, "index.html"))) {
    app.use(express.static(webDir));
    app.get(/.*/, (req, res) => res.sendFile(path.join(webDir, "index.html")));
  } else {
    app.get("/", (req, res) => res.send("IntelliReserve API"));
  }

  // Final error handler: never leak internals. Malformed JSON and cast errors are client errors.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === "entity.parse.failed" || err.type === "entity.too.large" || err.status === 400 || err.status === 413 || err.name === "CastError") {
      return res.status(err.status === 413 || err.type === "entity.too.large" ? 413 : 400).json({ message: "Invalid request" });
    }
    if (err.status && err.expose) return res.status(err.status).json({ message: err.message });
    console.error("Request failed:", err.name, err.message);
    return res.status(500).json({ message: "Server error" });
  });
  return app;
}

module.exports = { createApp };
