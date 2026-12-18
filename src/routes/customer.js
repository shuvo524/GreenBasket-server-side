const router = require("express").Router();
const { col } = require("../config/db");
const { requireAuth, requireRole } = require("../middleware/auth");
const {
  ApiError,
  asyncHandler,
  ok,
  toObjectId,
  couponDiscount,
  parseInteger,
  isValidPhone,
} = require("../utils/helpers");
const { enrichedCart, getCartDoc, saveCart } = require("../services/cart");

router.use(["/customer", "/wishlist", "/reviews", "/coupons", "/profile"], requireAuth);

// GET /api/customer/stats — aggregation
router.get(
  "/customer/stats",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const orders = await col("orders");
    const [agg] = await orders
      .aggregate([
        { $match: { customerId: req.user.id } },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            pendingOrders: { $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] } },
            completedOrders: { $sum: { $cond: [{ $eq: ["$status", "Delivered"] }, 1, 0] } },
            cancelledOrders: { $sum: { $cond: [{ $eq: ["$status", "Cancelled"] }, 1, 0] } },
            totalSpent: {
              $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$total", 0] },
            },
          },
        },
      ])
      .toArray();
    const recentOrders = await orders
      .find({ customerId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(5)
      .toArray();
    ok(res, {
      totalOrders: agg?.totalOrders || 0,
      pendingOrders: agg?.pendingOrders || 0,
      completedOrders: agg?.completedOrders || 0,
      cancelledOrders: agg?.cancelledOrders || 0,
      totalSpent: agg?.totalSpent || 0,
      recentOrders,
    });
  })
);

// ---- Wishlist ----
router.get(
  "/wishlist",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const doc = await (await col("wishlists")).findOne({ customerId: req.user.id });
    const ids = (doc?.productIds || []).map(toObjectId).filter(Boolean);
    const items = ids.length
      ? await (await col("products")).find({ _id: { $in: ids } }).toArray()
      : [];
    ok(res, items);
  })
);

router.post(
  "/wishlist",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.body?.productId);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const product = await (await col("products")).findOne({ _id });
    if (!product) throw new ApiError(404, "Product not found");
    await (await col("wishlists")).updateOne(
      { customerId: req.user.id },
      { $addToSet: { productIds: String(_id) }, $set: { updatedAt: new Date() } },
      { upsert: true }
    );
    ok(res, { productId: String(_id), wishlisted: true }, 201);
  })
);

router.delete(
  "/wishlist/:productId",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    await (await col("wishlists")).updateOne(
      { customerId: req.user.id },
      { $pull: { productIds: req.params.productId } }
    );
    ok(res, { productId: req.params.productId, wishlisted: false });
  })
);

// Move wishlist item to cart (single-store rule applies)
router.post(
  "/wishlist/:productId/move-to-cart",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.productId);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const product = await (await col("products")).findOne({ _id });
    if (!product) throw new ApiError(404, "Product not found");
    if (product.stock <= 0) throw new ApiError(400, "This product is out of stock");
    const cart = await getCartDoc(req.user.id);
    if (cart.items?.length && cart.storeId && cart.storeId !== product.storeId)
      return res.status(409).json({
        success: false,
        code: "DIFFERENT_STORE",
        message: `Your cart has items from ${cart.storeName || "another store"}. Clear it first.`,
      });
    const items = cart.items || [];
    const existing = items.find((i) => i.productId === String(_id));
    if (existing) {
      if (existing.qty + 1 > product.stock) throw new ApiError(400, "Not enough stock");
      existing.qty += 1;
    } else items.push({ productId: String(_id), qty: 1 });
    await saveCart(req.user.id, items, product.storeId, product.storeName);
    await (await col("wishlists")).updateOne(
      { customerId: req.user.id },
      { $pull: { productIds: String(_id) } }
    );
    ok(res, await enrichedCart(req.user.id));
  })
);

// ---- Reviews (delivered purchase only, one per user per product) ----
router.post(
  "/reviews",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const { productId, rating, comment = "" } = req.body || {};
    const _id = toObjectId(productId);
    const stars = parseInteger(rating);
    if (!_id) throw new ApiError(400, "Invalid product id");
    if (stars === null || stars < 1 || stars > 5)
      throw new ApiError(400, "Rating must be a whole number between 1 and 5");
    const product = await (await col("products")).findOne({ _id });
    if (!product) throw new ApiError(404, "Product not found");
    const purchased = await (await col("orders")).findOne({
      customerId: req.user.id,
      status: "Delivered",
      "items.productId": String(_id),
    });
    if (!purchased)
      throw new ApiError(403, "You can only review products from your delivered orders");
    const reviews = await col("reviews");
    await reviews.updateOne(
      { productId: String(_id), userId: req.user.id },
      {
        $set: {
          productId: String(_id),
          userId: req.user.id,
          userName: req.user.name,
          userImage: req.user.image,
          rating: stars,
          comment: String(comment).trim().slice(0, 1000),
          updatedAt: new Date(),
        },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true }
    );
    const [agg] = await reviews
      .aggregate([
        { $match: { productId: String(_id) } },
        { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
      ])
      .toArray();
    await (await col("products")).updateOne(
      { _id },
      { $set: { ratingAvg: Math.round((agg?.avg || 0) * 10) / 10, ratingCount: agg?.count || 0 } }
    );
    ok(res, await reviews.findOne({ productId: String(_id), userId: req.user.id }), 201);
  })
);

// ---- Coupon validation ----
router.post(
  "/coupons/validate",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const code = String(req.body?.code || "").trim().toUpperCase();
    if (!code) throw new ApiError(400, "Coupon code is required");
    const coupon = await (await col("coupons")).findOne({ code });
    if (!coupon) throw new ApiError(400, "Invalid coupon code");
    const cart = await enrichedCart(req.user.id);
    const discount = couponDiscount(coupon, cart.subtotal);
    ok(res, {
      code: coupon.code,
      discount,
      subtotal: cart.subtotal,
      deliveryCharge: cart.subtotal - discount >= 1000 ? 0 : cart.deliveryCharge,
      total: Math.max(0, cart.subtotal - discount + (cart.subtotal - discount >= 1000 ? 0 : cart.deliveryCharge)),
    });
  })
);

// ---- Profile (all roles) ----
router.get("/profile", asyncHandler(async (req, res) => ok(res, req.user)));

router.patch(
  "/profile",
  asyncHandler(async (req, res) => {
    const { name, image, phone, address } = req.body || {};
    const update = {};
    if (name !== undefined) update.name = String(name).trim();
    if (image !== undefined) update.image = String(image).trim();
    if (phone !== undefined) update.phone = String(phone).trim();
    if (address !== undefined) update.address = String(address).trim();
    if (update.name !== undefined && !update.name)
      throw new ApiError(400, "Name cannot be empty");
    if (update.phone && !isValidPhone(update.phone))
      throw new ApiError(400, "Please enter a valid phone number (6-15 digits)");
    if (!Object.keys(update).length) throw new ApiError(400, "Nothing to update");
    update.updatedAt = new Date();
    const _id = toObjectId(req.user.id);
    await (await col("user")).updateOne(_id ? { _id } : { id: req.user.id }, { $set: update });
    ok(res, { ...req.user, ...update });
  })
);

module.exports = router;
