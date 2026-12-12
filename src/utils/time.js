/**
 * Campus-time helpers.
 *
 * server.js sets process.env.TZ to CAMPUS_TIMEZONE (default Asia/Kolkata), so
 * the local-time Date constructors below operate in campus time. Booking
 * intervals are half-open: [start, end). Two intervals overlap when
 * a.start < b.end && a.end > b.start, so 10:00–12:00 and 12:00–13:00 do not.
 */
const { HttpError } = require("./validation");

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Parse YYYY-MM-DD + HH:MM in campus time; rejects impossible dates such as 2026-02-30. */
function parseLocalDateTime(date, time) {
  const d = typeof date === "string" && DATE.exec(date);
  const t = typeof time === "string" && TIME.exec(time);
  if (!d || !t) throw new HttpError(400, "Use date YYYY-MM-DD and time HH:MM (24-hour)");
  const [y, m, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
  const value = new Date(y, m - 1, day, Number(t[1]), Number(t[2]), 0, 0);
  if (value.getFullYear() !== y || value.getMonth() !== m - 1 || value.getDate() !== day) {
    throw new HttpError(400, "Date does not exist");
  }
  return value;
}

/** Returns {start, end} for a same-day booking window; validates ordering. */
function parseInterval(date, startTime, endTime) {
  const start = parseLocalDateTime(date, startTime);
  const end = parseLocalDateTime(date, endTime);
  if (end <= start) throw new HttpError(400, "End time must be after start time");
  return { start, end };
}

/** Calendar month (campus time) containing `when`: [start of month, start of next month). */
function monthWindow(when) {
  const d = new Date(when);
  return { start: new Date(d.getFullYear(), d.getMonth(), 1), end: new Date(d.getFullYear(), d.getMonth() + 1, 1) };
}

/** Parse YYYY-MM into a month window; null for missing input. */
function parseMonth(value) {
  if (value === undefined) return null;
  const m = typeof value === "string" && /^(\d{4})-(\d{2})$/.exec(value);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw new HttpError(400, "Month must be YYYY-MM");
  return monthWindow(new Date(Number(m[1]), Number(m[2]) - 1, 1));
}

const overlaps = (a, b) => a.start < b.end && a.end > b.start;

module.exports = { parseLocalDateTime, parseInterval, monthWindow, parseMonth, overlaps };
