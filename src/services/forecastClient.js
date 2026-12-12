/**
 * Client for the optional Python forecasting service. Every call has a short
 * timeout and returns null on any failure: forecasts are advisory and must
 * never block booking.
 */
const FORECAST_URL = () => process.env.FORECAST_URL || "http://127.0.0.1:5005";

async function getJson(path, timeoutMs) {
  const response = await fetch(`${FORECAST_URL()}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  const body = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, body };
}

/** Aggregate daily demand for a YYYY-MM-DD date, or null if unavailable. */
async function fetchDemandForDate(date, timeoutMs = 2000) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  try {
    const { ok, body } = await getJson(`/api/ai/demand?date=${encodeURIComponent(date)}`, timeoutMs);
    return ok ? body : null;
  } catch {
    return null;
  }
}

/**
 * Proxy helper for analytics routes: returns {status, body}. Service failures
 * map to 503 with a clear message instead of an indefinite client wait.
 */
async function proxy(path, timeoutMs = 8000) {
  try {
    const { ok, status, body } = await getJson(path, timeoutMs);
    if (ok) return { status: 200, body };
    return { status: status >= 400 && status < 500 ? status : 503, body: { message: body?.error || "Forecasting service error", serviceAvailable: true } };
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      status: 503,
      body: {
        message: timedOut ? "Forecasting service timed out" : "Forecasting service is not running (expected on port 5005)",
        serviceAvailable: false
      }
    };
  }
}

module.exports = { fetchDemandForDate, proxy };
