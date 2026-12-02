import { Url } from "../../models/Url.js";
import { config } from "../../shared/config.js";
import { keys, streams } from "../../shared/keys.js";
import { logger } from "../../shared/logger.js";
import { isReservedCode } from "../../shared/shortCode.js";
import { checkCustomCode, checkOriginalUrl } from "./validation.js";

const DUPLICATE_KEY = 11000; // MongoDB's error code when a unique index refuses an insert

// POST /shorten   body: { originalUrl, customCode? }
export function createShortenHandler({ redis, idGenerator }) {
  return async function shorten(req, res) {
    const { originalUrl, customCode } = req.body ?? {};

    // 1. Check the input
    const error = checkOriginalUrl(originalUrl) || checkCustomCode(customCode);
    if (error) return res.status(400).json({ error });

    // 2. Save to MongoDB. The unique index on shortCode is what stops duplicates,
    //    even if two copies try to save the same code at the same moment.
    let link;
    if (customCode) {
      try {
        link = await Url.create({ shortCode: customCode, originalUrl });
      } catch (err) {
        if (err.code === DUPLICATE_KEY) return res.status(409).json({ error: "Custom short code already exists" });
        throw err;
      }
    } else {
      try {
        link = await saveWithGeneratedCode(originalUrl, idGenerator);
      } catch (err) {
        // Generated codes need the Redis counter. If Redis is down, say so clearly.
        logger.error({ err: err.message }, "could not generate a short code");
        return res.status(503).json({ error: "Cannot create links right now, please retry shortly" });
      }
    }

    // 3. Warm the cache: the link will probably be opened soon, so put it in Redis now.
    //    (This also overwrites any old "not found" entry for this code.)
    //    The link is already saved, so a cache failure must not fail the request.
    try {
      await redis.setEx(keys.url(link.shortCode), config.cacheTtlSeconds, originalUrl);
    } catch (err) {
      logger.warn({ err: err.message, shortCode: link.shortCode }, "could not warm cache");
    }

    // 4. Tell the analytics side a link exists (it keeps its own copy of the details).
    await announceNewLink(redis, link);

    return res.status(201).json({
      message: "Short URL created successfully",
      shortUrl: `${config.publicBaseUrl}/${link.shortCode}`,
      shortCode: link.shortCode,
      originalUrl,
    });
  };
}

// A generated code can (very rarely) match a custom code someone already chose.
// If so, simply take the next number and try again.
async function saveWithGeneratedCode(originalUrl, idGenerator) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const shortCode = await idGenerator.nextCode();
    if (isReservedCode(shortCode)) continue;
    try {
      return await Url.create({ shortCode, originalUrl });
    } catch (err) {
      if (err.code !== DUPLICATE_KEY) throw err;
      logger.warn({ shortCode }, "generated code already taken, trying the next one");
    }
  }
  throw new Error("Could not generate a free short code");
}

async function announceNewLink(redis, link) {
  try {
    await redis.xAdd(streams.links, "*", {
      shortCode: link.shortCode,
      originalUrl: link.originalUrl,
      createdAt: link.createdAt.toISOString(),
    });
  } catch (err) {
    // The link itself is saved; only its analytics details are missing. Log it and carry on.
    logger.error({ err: err.message, shortCode: link.shortCode }, "could not publish link-created event");
  }
}
