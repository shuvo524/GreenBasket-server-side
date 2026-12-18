const router = require("express").Router();
const { col } = require("../config/db");
const { requireAuth, requireRole } = require("../middleware/auth");
const {
  ApiError,
  asyncHandler,
  ok,
  toObjectId,
  slugify,
  ORDER_STATUSES,
  orderTransitionError,
  parseInteger,
  isValidPhone,
  fillSalesByDay,
  salesWindowStart,
} = require("../utils/helpers");
const { cancelOrder, syncCodDelivered } = require("../services/orders");

router.use(requireAuth, requireRole("manager"));

async function myStore(req) {
  const stores = await col("stores");
  if (req.user.storeId) {
    const _id = toObjectId(req.user.storeId);
    if (_id) {
      const store = await stores.findOne({ _id });
      if (store) return store;
    }
  }
  return stores.findOne({ managerId: req.user.id });
}

async function requireStore(req) {
  const store = await myStore(req);
  if (!store) throw new ApiError(400, "Create your store first from My Store");
  return store;
}

// GET /api/manager/stats — aggregation
router.get(
  "/stats",
  asyncHandler(async (req, res) => {
    const store = await myStore(req);
    if (!store)
      return ok(res, {
        hasStore: false,
        totalProducts: 0, availableProducts: 0, lowStockProducts: 0, outOfStockProducts: 0,
        totalOrders: 0, pendingOrders: 0, completedOrders: 0, totalSales: 0,
        recentOrders: [], ordersByStatus: [], salesByDay: [],
      });
    const storeId = String(store._id);
    const [productAgg] = await (await col("products"))
      .aggregate([
        { $match: { storeId } },
        {
          $group: {
            _id: null,
            totalProducts: { $sum: 1 },
            availableProducts: { $sum: { $cond: [{ $gt: ["$stock", 0] }, 1, 0] } },
            lowStockProducts: {
              $sum: { $cond: [{ $and: [{ $gt: ["$stock", 0] }, { $lte: ["$stock", 5] }] }, 1, 0] },
            },
            outOfStockProducts: { $sum: { $cond: [{ $eq: ["$stock", 0] }, 1, 0] } },
          },
        },
      ])
      .toArray();
    const orders = await col("orders");
    const [orderAgg] = await orders
      .aggregate([
        { $match: { storeId } },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            pendingOrders: { $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] } },
            completedOrders: { $sum: { $cond: [{ $eq: ["$status", "Delivered"] }, 1, 0] } },
            totalSales: {
              $sum: {
                $cond: [
                  { $or: [{ $eq: ["$paymentStatus", "Paid"] }, { $eq: ["$status", "Delivered"] }] },
                  "$total",
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray();
    const [ordersByStatus, salesByDay, recentOrders] = await Promise.all([
      orders.aggregate([{ $match: { storeId } }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
      orders
        .aggregate([
          { $match: { storeId, status: { $ne: "Cancelled" }, createdAt: { $gte: salesWindowStart(14) } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
              sales: { $sum: "$total" },
              orders: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray(),
      orders.find({ storeId }).sort({ createdAt: -1 }).limit(5).toArray(),
    ]);
    ok(res, {
      hasStore: true,
      totalProducts: productAgg?.totalProducts || 0,
      availableProducts: productAgg?.availableProducts || 0,
      lowStockProducts: productAgg?.lowStockProducts || 0,
      outOfStockProducts: productAgg?.outOfStockProducts || 0,
      totalOrders: orderAgg?.totalOrders || 0,
      pendingOrders: orderAgg?.pendingOrders || 0,
      completedOrders: orderAgg?.completedOrders || 0,
      totalSales: orderAgg?.totalSales || 0,
      ordersByStatus,
      salesByDay: fillSalesByDay(salesByDay, 14),
      recentOrders,
    });
  })
);

// ---- My store ----
router.get("/store", asyncHandler(async (req, res) => ok(res, await myStore(req))));

router.post(
  "/store",
  asyncHandler(async (req, res) => {
    if (await myStore(req)) throw new ApiError(409, "You already have a store");
    const { name, description = "", image = "", address = "", phone = "" } = req.body || {};
    if (!String(name || "").trim()) throw new ApiError(400, "Store name is required");
    if (String(phone).trim() && !isValidPhone(phone))
      throw new ApiError(400, "Please enter a valid phone number (6-15 digits)");
    const store = {
      name: String(name).trim(),
      slug: slugify(name),
      description: String(description).trim(),
      image: String(image).trim(),
      address: String(address).trim(),
      phone: String(phone).trim(),
      managerId: req.user.id,
      managerName: req.user.name,
      isActive: true,
      createdAt: new Date(),
    };
    const { insertedId } = await (await col("stores")).insertOne(store);
    const userId = toObjectId(req.user.id);
    await (await col("user")).updateOne(
      userId ? { _id: userId } : { id: req.user.id },
      { $set: { storeId: String(insertedId) } }
    );
    ok(res, { ...store, _id: insertedId }, 201);
  })
);

router.patch(
  "/store",
  asyncHandler(async (req, res) => {
    const store = await requireStore(req);
    const allowed = ["name", "description", "image", "address", "phone"];
    const update = {};
    for (const key of allowed)
      if (req.body?.[key] !== undefined) update[key] = String(req.body[key]).trim();
    if (update.name !== undefined && !update.name)
      throw new ApiError(400, "Store name cannot be empty");
    if (update.phone && !isValidPhone(update.phone))
      throw new ApiError(400, "Please enter a valid phone number (6-15 digits)");
    if (update.name) update.slug = slugify(update.name);
    update.updatedAt = new Date();
    await (await col("stores")).updateOne({ _id: store._id }, { $set: update });
    if (update.name)
      await (await col("products")).updateMany(
        { storeId: String(store._id) },
        { $set: { storeName: update.name } }
      );
    ok(res, { ...store, ...update });
  })
);

// ---- Products CRUD (own store only) ----
function validateProduct(body, partial = false) {
  const out = {};
  const fields = ["name", "description", "category", "image", "unit"];
  for (const f of fields) if (body[f] !== undefined) out[f] = String(body[f] ?? "").trim();
  for (const f of ["price", "discountedPrice"])
    if (body[f] !== undefined)
      out[f] = body[f] === null || body[f] === "" ? 0 : Number(body[f]);
  if (body.stock !== undefined) {
    const stock = parseInteger(body.stock);
    if (stock === null || stock < 0)
      throw new ApiError(400, "Stock must be a whole number of 0 or more");
    out.stock = stock;
  }
  if (body.isFeatured !== undefined) out.isFeatured = Boolean(body.isFeatured);
  if (!partial) {
    for (const f of ["name", "category", "image", "unit"])
      if (!out[f]) throw new ApiError(400, `${f} is required`);
    if (!(out.price > 0)) throw new ApiError(400, "A valid price is required");
  }
  // Partial updates may not blank out required text fields.
  for (const f of ["name", "category", "unit"])
    if (out[f] !== undefined && !out[f]) throw new ApiError(400, `${f} cannot be empty`);
  if (out.price !== undefined && (!Number.isFinite(out.price) || !(out.price > 0)))
    throw new ApiError(400, "Price must be greater than 0");
  if (out.discountedPrice !== undefined) {
    if (!Number.isFinite(out.discountedPrice) || out.discountedPrice < 0)
      throw new ApiError(400, "Discounted price cannot be negative");
    if (out.price && out.discountedPrice >= out.price)
      throw new ApiError(400, "Discounted price must be lower than the regular price");
  }
  return out;
}

async function assertCategoryExists(category) {
  const found = await (await col("categories")).findOne({ name: category });
  if (!found) throw new ApiError(400, `Category "${category}" does not exist`);
}

router.get(
  "/products",
  asyncHandler(async (req, res) => {
    const store = await myStore(req);
    if (!store) return ok(res, []);
    const items = await (await col("products"))
      .find({ storeId: String(store._id) })
      .sort({ createdAt: -1 })
      .toArray();
    ok(res, items);
  })
);

router.post(
  "/products",
  asyncHandler(async (req, res) => {
    const store = await requireStore(req);
    const data = validateProduct(req.body || {});
    await assertCategoryExists(data.category);
    const product = {
      ...data,
      slug: slugify(data.name),
      description: data.description || "",
      discountedPrice: data.discountedPrice || 0,
      stock: data.stock ?? 0,
      isFeatured: data.isFeatured || false,
      storeId: String(store._id),
      storeName: store.name,
      ratingAvg: 0,
      ratingCount: 0,
      createdAt: new Date(),
    };
    const { insertedId } = await (await col("products")).insertOne(product);
    ok(res, { ...product, _id: insertedId }, 201);
  })
);

router.patch(
  "/products/:id",
  asyncHandler(async (req, res) => {
    const store = await requireStore(req);
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const data = validateProduct(req.body || {}, true);
    if (data.category !== undefined) await assertCategoryExists(data.category);
    const existing = await (await col("products")).findOne({ _id, storeId: String(store._id) });
    if (!existing) throw new ApiError(404, "Product not found in your store");
    const mergedPrice = data.price !== undefined ? data.price : existing.price;
    const mergedDiscount =
      data.discountedPrice !== undefined ? data.discountedPrice : existing.discountedPrice || 0;
    if (mergedDiscount > 0 && mergedDiscount >= mergedPrice)
      throw new ApiError(400, "Discounted price must be lower than the regular price");
    if (data.name) data.slug = slugify(data.name);
    data.updatedAt = new Date();
    const result = await (await col("products")).findOneAndUpdate(
      { _id, storeId: String(store._id) },
      { $set: data },
      { returnDocument: "after" }
    );
    ok(res, result);
  })
);

router.delete(
  "/products/:id",
  asyncHandler(async (req, res) => {
    const store = await requireStore(req);
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const result = await (await col("products")).deleteOne({ _id, storeId: String(store._id) });
    if (!result.deletedCount) throw new ApiError(404, "Product not found in your store");
    ok(res, { deleted: true });
  })
);

// ---- Orders ----
router.get(
  "/orders",
  asyncHandler(async (req, res) => {
    const store = await myStore(req);
    if (!store) return ok(res, []);
    const filter = { storeId: String(store._id) };
    if (req.query.status) filter.status = req.query.status;
    const items = await (await col("orders")).find(filter).sort({ createdAt: -1 }).toArray();
    ok(res, items);
  })
);

router.patch(
  "/orders/:id/status",
  asyncHandler(async (req, res) => {
    const store = await requireStore(req);
    const { status } = req.body || {};
    if (!ORDER_STATUSES.includes(status)) throw new ApiError(400, "Invalid order status");
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid order id");
    const orders = await col("orders");
    const order = await orders.findOne({ _id, storeId: String(store._id) });
    if (!order) throw new ApiError(404, "Order not found in your store");
    const transitionError = orderTransitionError(order.status, status);
    if (transitionError) throw new ApiError(400, transitionError);

    if (status === "Cancelled") {
      // Paid orders go to Refund Pending; stock/coupon/transaction sync inside.
      const cancelled = await cancelOrder(order, {
        reason: "Cancelled by store",
        ...(order.paymentStatus === "Paid" ? { paymentStatus: "Refund Pending" } : {}),
      });
      return ok(res, cancelled || (await orders.findOne({ _id })));
    }

    await orders.updateOne(
      { _id },
      { $set: { status }, $push: { statusHistory: { status, at: new Date() } } }
    );
    // COD orders are collected on delivery: transaction becomes Paid too.
    if (status === "Delivered" && order.paymentMethod === "COD")
      await syncCodDelivered(order);
    ok(res, await orders.findOne({ _id }));
  })
);

module.exports = router;
