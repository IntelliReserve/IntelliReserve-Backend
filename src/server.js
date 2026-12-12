require("dotenv").config();
const mongoose = require("mongoose");
const { createApp } = require("./app");

const production = process.env.NODE_ENV === "production";
const port = Number(process.env.PORT || 8000);
const mongoUrl = process.env.MONGO_URI;
const sessionSecret = process.env.SESSION_SECRET;
if (!mongoUrl || !sessionSecret || sessionSecret.length < 32) {
  throw new Error("MONGO_URI and SESSION_SECRET (32+ characters) are required");
}
if (sessionSecret.startsWith("replace-with")) {
  throw new Error("SESSION_SECRET is still the placeholder from .env.example; generate a random value (see SETUP.md)");
}
// All server-side date arithmetic (booking parsing, monthly quota periods) uses the campus timezone.
process.env.TZ = process.env.CAMPUS_TIMEZONE || "Asia/Kolkata";
const origins = (process.env.APP_ORIGINS || (production ? "" : "http://localhost:5173,http://localhost:8000"))
  .split(",").map(x => x.trim()).filter(Boolean);
if (production && !origins.length) throw new Error("Set APP_ORIGINS to the public HTTPS application origin");

mongoose.connect(mongoUrl)
  .then(() => {
    const app = createApp({
      sessionSecret,
      origins,
      production,
      trustProxy: process.env.TRUST_PROXY === "1",
      webDist: process.env.WEB_DIST
    });
    // Bind to loopback unless HOST is set explicitly (e.g. 0.0.0.0 behind a reverse proxy).
    const host = process.env.HOST || "127.0.0.1";
    app.listen(port, host, () => console.log(`IntelliReserve API on http://${host}:${port}`));
  })
  .catch(err => {
    console.error("Database connection failed:", err.name);
    process.exit(1);
  });
