/**
 * Authenticated proxy to the optional local chat service (FastAPI, port 8001).
 *
 * The API sends the chat service the list of ACTIVE rooms and blocks from
 * MongoDB with each message, so the assistant can only refer to rooms that
 * really exist. The chat service never receives user identities or bookings
 * and cannot create or change bookings.
 */
const express = require("express");
const Resource = require("../models/resource");
const { sendError } = require("../utils/validation");

const router = express.Router();
const CHAT_URL = () => process.env.CHAT_URL || "http://127.0.0.1:8001";
const CHAT_TIMEOUT_MS = () => Number(process.env.CHAT_TIMEOUT_MS || 45000);

const isTimeout = err => err?.name === "TimeoutError" || err?.name === "AbortError";

router.get("/chat/health", async (req, res) => {
  try {
    const response = await fetch(`${CHAT_URL()}/health`, { signal: AbortSignal.timeout(3000) });
    const body = await response.json().catch(() => ({}));
    return res.status(200).json({ available: response.ok, ...body });
  } catch {
    return res.status(200).json({ available: false, status: "unreachable" });
  }
});

router.post("/chat", async (req, res) => {
  try {
    const { message } = req.body || {};
    if (typeof message !== "string" || !message.trim() || message.length > 1000) {
      return res.status(400).json({ reply: "Please type a question (up to 1000 characters).", available: true });
    }
    const resources = await Resource.find({ isActive: true }).select("name block type capacity -_id").sort({ name: 1 }).lean();
    try {
      const response = await fetch(`${CHAT_URL()}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: message.trim(), resources }),
        signal: AbortSignal.timeout(CHAT_TIMEOUT_MS())
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || typeof body?.reply !== "string") {
        return res.status(502).json({ reply: "The assistant service returned an error. Please try again later.", available: false });
      }
      return res.status(200).json({ ...body, available: true });
    } catch (err) {
      console.error("Chat service unavailable:", err.name);
      return res.status(503).json({
        reply: isTimeout(err)
          ? "The assistant took too long to answer. Please try again."
          : "The assistant is offline: the local chat service (port 8001) is not running.",
        available: false
      });
    }
  } catch (error) {
    return sendError(res, error, "AI Chat Error");
  }
});

module.exports = router;
