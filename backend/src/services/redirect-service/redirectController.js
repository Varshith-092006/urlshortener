import { logger } from "../../shared/logger.js";
import { isValidCodeFormat } from "../../shared/shortCode.js";

// GET /:code  ->  302 redirect to the original URL
export function createRedirectHandler({ linkLookup, clickPublisher }) {
  return async function redirect(req, res) {
    const { code } = req.params;

    // Junk like "/wp-admin.php" is rejected here, before touching any cache or database.
    if (!isValidCodeFormat(code)) return res.status(404).json({ error: "Short URL not found" });

    let originalUrl;
    try {
      originalUrl = await linkLookup.find(code);
    } catch (err) {
      // Not cached AND the database is failing (or its circuit breaker is open).
      logger.error({ err: err.message, code }, "lookup failed");
      return res.status(503).json({ error: "Service temporarily unavailable, please retry" });
    }

    if (!originalUrl) return res.status(404).json({ error: "Short URL not found" });

    clickPublisher.publish(code); // fire-and-forget: don't make the user wait for analytics

    // 302 (temporary) instead of 301 (permanent): browsers won't remember the redirect,
    // so every click comes back to us and gets counted.
    res.set("Cache-Control", "private, max-age=0");
    return res.redirect(302, originalUrl);
  };
}
