/**
 * Cross-site request forgery (CSRF) and origin protection for the JSON API.
 *
 * State-changing requests (anything except GET/HEAD/OPTIONS) must:
 *  1. carry `X-Requested-With: XMLHttpRequest`. Browsers cannot attach a custom
 *     header to a cross-site request without a CORS preflight, and the CORS
 *     policy only approves the configured origins, so a forged form post or
 *     cross-site fetch cannot satisfy this check.
 *  2. if an Origin header is present, come from an allowed origin.
 * The session cookie is additionally SameSite=Lax and HttpOnly.
 */
function csrfAndOrigin(allowedOrigins, safeMethods) {
  return (req, res, next) => {
    if (safeMethods.has(req.method)) return next();
    const origin = req.get("origin");
    if (origin && !allowedOrigins.has(origin)) return res.status(403).json({ message: "Origin not allowed" });
    if (req.get("x-requested-with") !== "XMLHttpRequest") {
      return res.status(403).json({ message: "Missing anti-CSRF header" });
    }
    return next();
  };
}

function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  if (req.path.startsWith("/api")) res.setHeader("Cache-Control", "no-store");
  next();
}

module.exports = { csrfAndOrigin, securityHeaders };
