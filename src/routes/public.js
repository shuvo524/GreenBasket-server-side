const router = require("express").Router();
const { col } = require("../config/db");
const {
  ApiError,
  asyncHandler,
  ok,
  toObjectId,
  pagination,
  EFFECTIVE_PRICE_EXPR,
  escapeRegex,
  isValidEmail,
  hasControlChars,
} = require("../utils/helpers");
const { deactivatedStoreIds } = require("../services/visibility");
const { rateLimit, byIp } = require("../middleware/rateLimit");

// Categories change rarely: CDN cache + short in-memory cache on warm
// instances so mobile clients don't wait on Mongo. The public catalogue
// (products/stores) gets a very short shared cache so repeat home/shop
// loads are served from the CDN edge instead of waking Mongo; stock or
// manager changes still appear within about 30 seconds, and checkout
// always re-validates stock server-side, so this cannot oversell.
const memCache = new Map();
function catalogueCache(_req, res, next) {
  res.set("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
  next();
}
function publicCache(ttlMs = 30000) {
  return (req, res, next) => {
    res.set("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    const key = req.originalUrl;
    const hit = memCache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return res.status(200).json(hit.body);
    const origJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode === 200) {
        if (memCache.size > 200) memCache.clear();
        memCache.set(key, { at: Date.now(), body });
      }
      return origJson(body);
    };
    next();
  };
}

// GET /api/products?search&category&store&minPrice&maxPrice&sort&page&limit&featured&offers
// Price filter/sort use the EFFECTIVE price (discountedPrice when valid).
// Search ranks name matches first, then store, category, description.
// Products of deactivated managers are hidden.
router.get(
  "/products",
  catalogueCache,
  asyncHandler(async (req, res) => {
    const { search, category, store, storeId, minPrice, maxPrice, sort, featured, offers } =
      req.query;
    // Query values must be plain strings — ?search[$regex]=... style
    // operator objects/arrays are rejected, never passed toward Mongo.
    // Control characters (e.g. search=honey%00x) are rejected too: a NUL
    // byte inside a Mongo $regexMatch pattern throws a 500.
    for (const [name, value] of Object.entries({
      search, category, store, storeId, minPrice, maxPrice, sort, featured, offers,
      page: req.query.page, limit: req.query.limit,
    })) {
      if (value !== undefined && typeof value !== "string")
        throw new ApiError(400, `Invalid ${name} parameter`);
      if (typeof value === "string" && (value.length > 200 || hasControlChars(value)))
        throw new ApiError(400, `Invalid ${name} parameter`);
    }
    // storeId is accepted as an alias of store; an invalid id must 400
    // instead of silently returning the full catalogue.
    if (store && storeId && store !== storeId)
      throw new ApiError(400, "Invalid store parameter");
    const storeFilter = store || storeId || "";
    if (storeFilter && !toObjectId(storeFilter))
      throw new ApiError(400, "Invalid store parameter");
    if (featured !== undefined && !["true", "false"].includes(featured))
      throw new ApiError(400, "Invalid featured parameter");
    if (offers !== undefined && !["true", "false"].includes(offers))
      throw new ApiError(400, "Invalid offers parameter");
    const products = await col("products");
    const hiddenStores = await deactivatedStoreIds();
    const match = {};
    if (category && String(category).trim().toLowerCase() !== "all") {
      // Accept the category name ("Beverages", "Dairy & Eggs") or its slug
      // ("beverages", "dairy-eggs"), case-insensitively.
      const raw = String(category).trim();
      const exact = { $regex: `^${escapeRegex(raw)}$`, $options: "i" };
      const known = await (await col("categories")).findOne({
        $or: [{ slug: exact }, { name: exact }],
      });
      if (known) {
        match.category = known.name;
      } else {
        const words = raw
          .toLowerCase()
          .replace(/[-_]+/g, " ")
          .replace(/\s*&\s*/g, " ")
          .split(/\s+/)
          .filter(Boolean)
          .map(escapeRegex);
        match.category = {
          $regex: `^${words.join("[\\s&]+")}$`,
          $options: "i",
        };
      }
    }
    if (storeFilter) match.storeId = String(storeFilter);
    if (featured === "true") match.isFeatured = true;
    if (hiddenStores.length) match.storeId = { ...(match.storeId ? { $eq: match.storeId } : {}), $nin: hiddenStores };

    const pipeline = [{ $match: match }, { $addFields: { effectivePrice: EFFECTIVE_PRICE_EXPR } }];

    if (offers === "true")
      pipeline.push({
        $match: { $expr: { $and: [{ $gt: ["$discountedPrice", 0] }, { $lt: ["$discountedPrice", "$price"] }] } },
      });

    if (minPrice || maxPrice) {
      const priceMatch = {};
      if (minPrice) {
        if (!/^\d+(\.\d{1,2})?$/.test(minPrice.trim()))
          throw new ApiError(400, "Invalid minimum price");
        priceMatch.$gte = Number(minPrice);
      }
      if (maxPrice) {
        if (!/^\d+(\.\d{1,2})?$/.test(maxPrice.trim()))
          throw new ApiError(400, "Invalid maximum price");
        priceMatch.$lte = Number(maxPrice);
      }
      if (
        priceMatch.$gte !== undefined &&
        priceMatch.$lte !== undefined &&
        priceMatch.$gte > priceMatch.$lte
      )
        throw new ApiError(400, "Minimum price cannot exceed maximum price");
      pipeline.push({ $match: { effectivePrice: priceMatch } });
    }

    const searching = Boolean(search && String(search).trim());
    if (searching) {
      const pattern = escapeRegex(String(search).trim());
      const rx = { $regexMatch: { input: { $ifNull: ["$name", ""] }, regex: pattern, options: "i" } };
      const fieldRx = (field) => ({
        $regexMatch: { input: { $ifNull: [`$${field}`, ""] }, regex: pattern, options: "i" },
      });
      pipeline.push(
        {
          $addFields: {
            searchRank: {
              $switch: {
                branches: [
                  { case: rx, then: 0 },
                  { case: fieldRx("storeName"), then: 1 },
                  { case: fieldRx("category"), then: 2 },
                  { case: fieldRx("description"), then: 3 },
                ],
                default: 99,
              },
            },
          },
        },
        { $match: { searchRank: { $lt: 99 } } }
      );
    }

    const sortMap = {
      "price-asc": { effectivePrice: 1, createdAt: -1 },
      "price-desc": { effectivePrice: -1, createdAt: -1 },
      rating: { ratingAvg: -1, createdAt: -1 },
      name: { name: 1 },
      newest: { createdAt: -1 },
    };
    if (sort !== undefined && !sortMap[sort])
      throw new ApiError(400, "Invalid sort parameter");
    const chosenSort = sortMap[sort] || { createdAt: -1 };
    const { page, limit, skip } = pagination(req);
    const [result] = await products
      .aggregate([
        ...pipeline,
        {
          $facet: {
            items: [
              { $sort: searching ? { searchRank: 1, ...chosenSort } : chosenSort },
              { $skip: skip },
              { $limit: limit },
              { $project: { searchRank: 0 } },
            ],
            total: [{ $count: "count" }],
          },
        },
      ])
      .toArray();
    const items = result?.items || [];
    const total = result?.total?.[0]?.count || 0;
    ok(res, items, 200, {
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  })
);

router.get(
  "/products/:id",
  catalogueCache,
  asyncHandler(async (req, res) => {
    const products = await col("products");
    const _id = toObjectId(req.params.id);
    const product = _id
      ? await products.findOne({ _id })
      : await products.findOne({ slug: String(req.params.id).toLowerCase() });
    const hiddenStores = await deactivatedStoreIds();
    if (!product || hiddenStores.includes(product.storeId))
      throw new ApiError(404, "Product not found");
    const relatedFilter = { category: product.category, _id: { $ne: product._id } };
    if (hiddenStores.length) relatedFilter.storeId = { $nin: hiddenStores };
    const [reviews, related] = await Promise.all([
      (await col("reviews")).find({ productId: String(product._id) }).sort({ createdAt: -1 }).limit(50).toArray(),
      products.find(relatedFilter).sort({ ratingAvg: -1 }).limit(8).toArray(),
    ]);
    ok(res, { ...product, reviews, related });
  })
);

router.get(
  "/categories",
  publicCache(60000),
  asyncHandler(async (_req, res) => {
    const categories = await (await col("categories")).find({}).sort({ name: 1 }).toArray();
    ok(res, categories);
  })
);

// Stores share the short catalogue cache above.
router.get(
  "/stores",
  catalogueCache,
  asyncHandler(async (_req, res) => {
    const hiddenStores = await deactivatedStoreIds();
    const filter = hiddenStores.length
      ? { _id: { $nin: hiddenStores.map(toObjectId).filter(Boolean) } }
      : {};
    const stores = await (await col("stores")).find(filter).sort({ createdAt: 1 }).toArray();
    ok(res, stores);
  })
);

router.get(
  "/stores/:id",
  catalogueCache,
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid store id");
    const hiddenStores = await deactivatedStoreIds();
    const store = await (await col("stores")).findOne({ _id });
    if (!store || hiddenStores.includes(String(_id))) throw new ApiError(404, "Store not found");
    const products = await (await col("products"))
      .find({ storeId: String(_id) })
      .sort({ createdAt: -1 })
      .limit(60)
      .toArray();
    ok(res, { ...store, products });
  })
);

// POST /api/newsletter {email} — public subscribe, duplicates are a success.
router.post(
  "/newsletter",
  rateLimit({ scope: "newsletter", limit: 10, keyFn: byIp }),
  // Global cap too: behind the client rewrite the per-IP key can be a
  // rotating proxy egress address, so IP limiting alone is not enough.
  rateLimit({ scope: "newsletter-global", limit: 60, keyFn: () => "all" }),
  asyncHandler(async (req, res) => {
    const email =
      typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!isValidEmail(email)) throw new ApiError(400, "Please enter a valid email address");
    const subscribers = await col("newsletterSubscribers");
    const existing = await subscribers.findOne({ email });
    if (existing)
      return ok(
        res,
        { email, subscribed: true, alreadySubscribed: true },
        200,
        { message: "You are already subscribed to our newsletter" }
      );
    await subscribers.updateOne(
      { email },
      { $setOnInsert: { email, createdAt: new Date() } },
      { upsert: true }
    );
    ok(
      res,
      { email, subscribed: true, alreadySubscribed: false },
      201,
      { message: "Subscribed to the GreenBasket newsletter" }
    );
  })
);

module.exports = router;
