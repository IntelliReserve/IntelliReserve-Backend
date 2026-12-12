// Runs before every test file: campus timezone and quiet, deterministic config.
process.env.TZ = process.env.CAMPUS_TIMEZONE || "Asia/Kolkata";
process.env.NODE_ENV = "test";
// Point optional services at a port nothing listens on unless a test overrides it.
process.env.FORECAST_URL = process.env.TEST_FORECAST_URL || "http://127.0.0.1:59998";
process.env.CHAT_URL = process.env.TEST_CHAT_URL || "http://127.0.0.1:59999";
