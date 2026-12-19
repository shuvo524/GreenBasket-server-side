const crypto = require("crypto");
const { col } = require("../config/db");
const { ApiError, asyncHandler } = require("../utils/helpers");

/**
 * Shared (Mongo-backed) fixed-window rate limiter. In-memory counters do
 * not work on serverless: every warm instance has its own map, so a
 * client rotating across instances never hits the limit (verified live
 * against the AI endpoint). One atomic $inc per request in a TTL'd
 * collection is shared by all instances.
 *
 * keyFn(req) returns the identity to limit (IP, user id, or a constant
 * for a global cap). Identities are hashed before storage.
 */
function rateLimit({ scope, limit, windowMs = 60000, keyFn, message }) {
  return asyncHandler(async (req, _res, next) => {
    const identity = String(keyFn ? keyFn(req) : req.ip || "unknown");
    const bucket = Math.floor(Date.now() / windowMs);
    const key = `${scope}:${crypto.createHash("sha256").update(identity).digest("hex")}:${bucket}`;
    try {
      const limits = await col("rateLimits");
      let doc;
      try {
        doc = await limits.findOneAndUpdate(
          { _id: key },
          {
            $inc: { count: 1 },
            $setOnInsert: { expiresAt: new Date((bucket + 1) * windowMs + windowMs) },
          },
          { upsert: true, returnDocument: "after" }
        );
      } catch (err) {
        // Concurrent first requests can race the upsert insert.
        if (err?.code !== 11000) throw err;
        doc = await limits.findOneAndUpdate(
          { _id: key },
          { $inc: { count: 1 } },
          { returnDocument: "after" }
        );
      }
      if (doc && doc.count > limit)
        throw new ApiError(429, message || "Too many requests. Please wait a minute and try again.");
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // Limiter storage failure must not take the endpoint down with it;
      // the underlying routes still require the database themselves.
      console.error("rate limit check failed", err?.message);
    }
    next();
  });
}

const byIp = (req) => req.ip || req.socket?.remoteAddress || "unknown";
const byUser = (req) => req.user?.id || byIp(req);

module.exports = { rateLimit, byIp, byUser };
