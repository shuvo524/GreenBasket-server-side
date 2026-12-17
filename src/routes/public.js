const router = require("express").Router();
const { col } = require("../config/db");
const { ApiError, asyncHandler, ok, toObjectId, pagination } = require("../utils/helpers");

// GET /api/products?search&category&store&minPrice&maxPrice&sort&page&limit&featured&offers
router.get(
  "/products",
  asyncHandler(async (req, res) => {
    const products = await col("products");
    const { search, category, store, minPrice, maxPrice, sort, featured, offers } = req.query;
    const filter = {};
    if (category && category !== "All") filter.category = category;
    if (store) filter.storeId = String(store);
    if (featured === "true") filter.isFeatured = true;
    if (offers === "true") filter.$expr = { $and: [{ $gt: ["$discountedPrice", 0] }, { $lt: ["$discountedPrice", "$price"] }] };
    if (minPrice || maxPrice) {
      filter.price = {};
      if (minPrice) filter.price.$gte = Number(minPrice);
      if (maxPrice) filter.price.$lte = Number(maxPrice);
    }
    if (search) {
      const rx = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      filter.$or = [{ name: rx }, { description: rx }, { category: rx }, { storeName: rx }];
    }
    const sortMap = {
      "price-asc": { price: 1 },
      "price-desc": { price: -1 },
      rating: { ratingAvg: -1 },
      name: { name: 1 },
      newest: { createdAt: -1 },
    };
    const { page, limit, skip } = pagination(req);
    const [items, total] = await Promise.all([
      products.find(filter).sort(sortMap[sort] || { createdAt: -1 }).skip(skip).limit(limit).toArray(),
      products.countDocuments(filter),
    ]);
    ok(res, items, 200, {
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  })
);

router.get(
  "/products/:id",
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const products = await col("products");
    const product = await products.findOne({ _id });
    if (!product) throw new ApiError(404, "Product not found");
    const [reviews, related] = await Promise.all([
      (await col("reviews")).find({ productId: String(_id) }).sort({ createdAt: -1 }).limit(50).toArray(),
      products
        .find({ category: product.category, _id: { $ne: _id } })
        .sort({ ratingAvg: -1 })
        .limit(8)
        .toArray(),
    ]);
    ok(res, { ...product, reviews, related });
  })
);

router.get(
  "/categories",
  asyncHandler(async (_req, res) => {
    const categories = await (await col("categories")).find({}).sort({ name: 1 }).toArray();
    ok(res, categories);
  })
);

router.get(
  "/stores",
  asyncHandler(async (_req, res) => {
    const stores = await (await col("stores")).find({}).sort({ createdAt: 1 }).toArray();
    ok(res, stores);
  })
);

router.get(
  "/stores/:id",
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid store id");
    const store = await (await col("stores")).findOne({ _id });
    if (!store) throw new ApiError(404, "Store not found");
    const products = await (await col("products"))
      .find({ storeId: String(_id) })
      .sort({ createdAt: -1 })
      .limit(60)
      .toArray();
    ok(res, { ...store, products });
  })
);

module.exports = router;
