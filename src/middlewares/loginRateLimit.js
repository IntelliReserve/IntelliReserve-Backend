/**
 * In-memory login throttle (no external dependency).
 *
 * Counts FAILED logins per (client IP, username) and per IP. After
 * MAX_PER_ACCOUNT failures for one username from one IP, or MAX_PER_IP failures
 * from one IP, further attempts get 429 until the window expires. A successful
 * login clears the (IP, username) counter.
 *
 * Limitation: state is per process and resets on restart; a multi-instance
 * deployment needs a shared store (e.g. MongoDB or Redis).
 */
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_ACCOUNT = 5;
const MAX_PER_IP = 50;

function createLoginLimiter({ windowMs = WINDOW_MS, maxPerAccount = MAX_PER_ACCOUNT, maxPerIp = MAX_PER_IP } = {}) {
  const hits = new Map(); // key -> {count, resetAt}
  const now = () => Date.now();
  const read = key => {
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now()) { hits.delete(key); return 0; }
    return entry.count;
  };
  const bump = key => {
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now()) hits.set(key, { count: 1, resetAt: now() + windowMs });
    else entry.count += 1;
  };
  const keys = req => {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const user = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase().slice(0, 100) : "";
    return { ipKey: `ip:${ip}`, accountKey: `acct:${ip}:${user}` };
  };
  // Opportunistic cleanup keeps the map bounded.
  const sweep = () => { const t = now(); for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k); };
  const timer = setInterval(sweep, windowMs);
  timer.unref?.();

  const middleware = (req, res, next) => {
    const { ipKey, accountKey } = keys(req);
    if (read(accountKey) >= maxPerAccount || read(ipKey) >= maxPerIp) {
      res.setHeader("Retry-After", String(Math.ceil(windowMs / 1000)));
      return res.status(429).json({ message: "Too many failed login attempts. Try again later." });
    }
    req.loginLimiter = {
      fail: () => { bump(accountKey); bump(ipKey); },
      succeed: () => { hits.delete(accountKey); }
    };
    return next();
  };
  middleware.reset = () => hits.clear();
  return middleware;
}

module.exports = { createLoginLimiter };
