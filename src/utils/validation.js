/**
 * Small, dependency-free input validation helpers.
 *
 * Every value from req.body/req.params/req.query is treated as untrusted:
 * type-checked before it reaches a Mongoose query so objects such as
 * {"$ne": null} can never be interpreted as query operators.
 */
const mongoose = require("mongoose");

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.expose = true;
    Object.assign(this, extra);
  }
}

const isObjectId = v => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v) && mongoose.isValidObjectId(v);

function requireObjectId(value, label = "id") {
  if (!isObjectId(value)) throw new HttpError(400, `Invalid ${label}`);
  return value;
}

/** Required or optional trimmed string with a maximum length. */
function str(value, { label, max = 200, required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${label} is required`);
    return "";
  }
  if (typeof value !== "string") throw new HttpError(400, `${label} must be text`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `${label} is required`);
  if (trimmed.length > max) throw new HttpError(400, `${label} must be at most ${max} characters`);
  return trimmed;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function email(value, label = "Faculty email") {
  const v = str(value, { label, max: 254, required: true }).toLowerCase();
  if (!EMAIL.test(v)) throw new HttpError(400, `Valid ${label.toLowerCase()} required`);
  return v;
}

const USERNAME = /^[A-Za-z0-9._-]{3,50}$/;
function newUsername(value) {
  const v = str(value, { label: "Username", max: 50, required: true });
  if (!USERNAME.test(v)) throw new HttpError(400, "Username must be 3–50 characters: letters, digits, dot, underscore or hyphen");
  return v;
}

function newPassword(value) {
  if (typeof value !== "string" || value.length < 12 || Buffer.byteLength(value) > 72) {
    throw new HttpError(400, "Password must be at least 12 characters and at most 72 bytes");
  }
  if (!value.trim()) throw new HttpError(400, "Password must not be blank");
  return value;
}

function optionalInt(value, { label, min, max }) {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number between ${min} and ${max}`);
  return n;
}

/** Send an HttpError as JSON (with any extra fields), or a generic 500 for anything else. */
function sendError(res, error, label = 'Request failed') {
  if (error instanceof HttpError) {
    const { status, message, expose, ...extra } = error; // eslint-disable-line no-unused-vars
    return res.status(status).json({ success: false, message, ...extra });
  }
  console.error(`${label}:`, error.name, error.message);
  return res.status(500).json({ message: 'Server error' });
}

module.exports = { HttpError, sendError, isObjectId, requireObjectId, str, email, newUsername, newPassword, optionalInt };
