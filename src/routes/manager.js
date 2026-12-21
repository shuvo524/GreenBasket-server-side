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
  parseMoney,
  cleanString,
  isValidImageUrl,
  isValidPhone,
  fillSalesByDay,
  salesWindowStart,
  SALES_TIMEZONE,
} = require("../utils/helpers");
const { cancelOrder, syncCodDelivered } = require("../services/orders");

router.use(requireAuth, requireRole("manager"));

/**
 * Every store assigned to this manager. Ownership comes only from
 * store.managerId — a user.storeId pointing at another manager's store
 * grants nothing. The demo manager runs all three seeded stores, so an
 * order placed at any of them can be advanced from this dashboard;
 * a manager still never sees or touches another manager's store.
 */
async function myStores(req) {
  return (await col("stores"))
    .find({ managerId: req.user.id })
    .sort({ createdAt: 1 })
    .toArray();
}

async function myStore(req) {
  const stores = await myStores(req);
  if (!stores.length) return null;
  // Primary store: the one recorded on the user doc, when still owned.
  return stores.find((store) => String(store._id) === String(req.user.storeId || "")) || stores[0];
}

async function myStoreIds(req) {
  return (await myStores(req)).map((store) => String(store._id));
}

/** Resolve an explicitly requested store, only if this manager owns it. */
async function ownedStore(req, storeId) {
  if (!storeId) return myStore(req);
  const stores = await myStores(req);
  const store = stores.find((item) => String(item._id) === String(storeId));
  if (!store) throw new ApiError(404, "Store not found in your stores");
  return store;
}

const STORE_LIMITS = { name: 100, description: 2000, image: 2048, address: 500, phone: 20 };

function validateStoreFields(body, { requireName = false } = {}) {
  const out = {};
  for (const [field, max] of Object.entries(STORE_LIMITS)) {
    if (body?.[field] === undefined) continue;
    const value = cleanString(body[field], max);
    if (value === null)
      throw new ApiError(400, `${field} must be text of at most ${max} characters`);
    out[field] = value;
  }
  if (requireName && !out.name) throw new ApiError(400, "Store name is required");
  if (out.name !== undefined && !out.name)
    throw new ApiError(400, "Store name cannot be empty");
  if (out.image && !isValidImageUrl(out.image))
    throw new ApiError(400, "Store image must be an http(s) image URL");
  if (out.phone && !isValidPhone(out.phone))
    throw new ApiError(400, "Please enter a valid phone number (6-15 digits)");
  return out;
}

// GET /api/manager/stats — aggregation
router.get(
  "/stats",
  asyncHandler(async (req, res) => {
    const storeIds = await myStoreIds(req);
    if (!storeIds.length)
      return ok(res, {
        hasStore: false,
        totalProducts: 0, availableProducts: 0, lowStockProducts: 0, outOfStockProducts: 0,
        totalOrders: 0, pendingOrders: 0, completedOrders: 0, totalSales: 0,
        recentOrders: [], ordersByStatus: [], salesByDay: [],
      });
    const storeId = { $in: storeIds };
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
            // Paid only, matching the sales chart and admin revenue
            // (COD orders become Paid on delivery).
            totalSales: {
              $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$total", 0] },
            },
          },
        },
      ])
      .toArray();
    const [ordersByStatus, salesByDay, recentOrders] = await Promise.all([
      orders.aggregate([{ $match: { storeId } }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
      orders
        .aggregate([
          // Paid orders only: unpaid Pending orders are not sales yet.
          { $match: { storeId, paymentStatus: "Paid", createdAt: { $gte: salesWindowStart(14) } } },
          {
            $group: {
              _id: {
                $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: SALES_TIMEZONE },
              },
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

// ---- My store(s) ----
router.get("/store", asyncHandler(async (req, res) => ok(res, await myStore(req))));
router.get("/stores", asyncHandler(async (req, res) => ok(res, await myStores(req))));

router.post(
  "/store",
  asyncHandler(async (req, res) => {
    if (await myStore(req)) throw new ApiError(409, "You already have a store");
    const fields = validateStoreFields(req.body || {}, { requireName: true });
    const store = {
      name: fields.name,
      slug: slugify(fields.name),
      description: fields.description || "",
      image: fields.image || "",
      address: fields.address || "",
      phone: fields.phone || "",
      managerId: req.user.id,
      managerName: req.user.name,
      isActive: true,
      createdAt: new Date(),
    };
    const { insertedId } = await (await col("stores")).insertOne(store);
    // Claim the store on the user doc atomically: two concurrent creates
    // both pass the myStore check above, but only one can claim an empty
    // storeId — the loser removes its orphan store.
    const userId = toObjectId(req.user.id);
    const claimed = await (await col("user")).updateOne(
      {
        ...(userId ? { _id: userId } : { id: req.user.id }),
        $or: [{ storeId: { $exists: false } }, { storeId: null }, { storeId: "" }],
      },
      { $set: { storeId: String(insertedId) } }
    );
    if (!claimed.modifiedCount) {
      await (await col("stores")).deleteOne({ _id: insertedId });
      throw new ApiError(409, "You already have a store");
    }
    ok(res, { ...store, _id: insertedId }, 201);
  })
);

router.patch(
  "/store",
  asyncHandler(async (req, res) => {
    // Edit the requested store when given (multi-store managers),
    // otherwise the primary store. Ownership is always verified.
    const store = await ownedStore(req, req.body?.storeId);
    if (!store) throw new ApiError(400, "Create your store first from My Store");
    const { storeId: _ignoredStoreId, ...fields } = req.body || {};
    const update = validateStoreFields(fields);
    if (!Object.keys(update).length) throw new ApiError(400, "Nothing to update");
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
  const textLimits = { name: 150, description: 2000, category: 80, image: 2048, unit: 30 };
  for (const [f, max] of Object.entries(textLimits)) {
    if (body[f] === undefined) continue;
    const value = cleanString(body[f], max);
    if (value === null)
      throw new ApiError(400, `${f} must be text of at most ${max} characters`);
    out[f] = value;
  }
  for (const f of ["price", "discountedPrice"]) {
    if (body[f] === undefined) continue;
    if (body[f] === null || body[f] === "") {
      out[f] = 0;
      continue;
    }
    const value = parseMoney(body[f]);
    if (value === null)
      throw new ApiError(400, `${f === "price" ? "Price" : "Discounted price"} must be a valid amount`);
    out[f] = value;
  }
  if (body.stock !== undefined) {
    const stock = parseInteger(body.stock);
    if (stock === null || stock < 0 || stock > 1000000)
      throw new ApiError(400, "Stock must be a whole number between 0 and 1000000");
    out.stock = stock;
  }
  if (body.isFeatured !== undefined) {
    if (typeof body.isFeatured !== "boolean")
      throw new ApiError(400, "isFeatured must be true or false");
    out.isFeatured = body.isFeatured;
  }
  if (!partial) {
    for (const f of ["name", "category", "image", "unit"])
      if (!out[f]) throw new ApiError(400, `${f} is required`);
    if (!(out.price > 0)) throw new ApiError(400, "A valid price is required");
  }
  // Partial updates may not blank out required text fields.
  for (const f of ["name", "category", "image", "unit"])
    if (out[f] !== undefined && !out[f]) throw new ApiError(400, `${f} cannot be empty`);
  if (out.image && !isValidImageUrl(out.image))
    throw new ApiError(400, "Product image must be an http(s) image URL");
  if (out.price !== undefined && !(out.price > 0))
    throw new ApiError(400, "Price must be greater than 0");
  if (out.discountedPrice !== undefined) {
    if (out.discountedPrice < 0)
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
    const storeIds = await myStoreIds(req);
    if (!storeIds.length) return ok(res, []);
    const items = await (await col("products"))
      .find({ storeId: { $in: storeIds } })
      .sort({ createdAt: -1 })
      .toArray();
    ok(res, items);
  })
);

router.post(
  "/products",
  asyncHandler(async (req, res) => {
    const store = await ownedStore(req, req.body?.storeId);
    if (!store) throw new ApiError(400, "Create your store first from My Store");
    const { storeId: _ignoredStoreId, ...productFields } = req.body || {};
    const data = validateProduct(productFields);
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
    const storeIds = await myStoreIds(req);
    if (!storeIds.length) throw new ApiError(400, "Create your store first from My Store");
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const data = validateProduct(req.body || {}, true);
    if (data.category !== undefined) await assertCategoryExists(data.category);
    const existing = await (await col("products")).findOne({ _id, storeId: { $in: storeIds } });
    if (!existing) throw new ApiError(404, "Product not found in your store");
    const mergedPrice = data.price !== undefined ? data.price : existing.price;
    const mergedDiscount =
      data.discountedPrice !== undefined ? data.discountedPrice : existing.discountedPrice || 0;
    if (mergedDiscount > 0 && mergedDiscount >= mergedPrice)
      throw new ApiError(400, "Discounted price must be lower than the regular price");
    if (data.name) data.slug = slugify(data.name);
    data.updatedAt = new Date();
    const result = await (await col("products")).findOneAndUpdate(
      { _id, storeId: { $in: storeIds } },
      { $set: data },
      { returnDocument: "after" }
    );
    ok(res, result);
  })
);

router.delete(
  "/products/:id",
  asyncHandler(async (req, res) => {
    const storeIds = await myStoreIds(req);
    if (!storeIds.length) throw new ApiError(400, "Create your store first from My Store");
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const result = await (await col("products")).deleteOne({ _id, storeId: { $in: storeIds } });
    if (!result.deletedCount) throw new ApiError(404, "Product not found in your store");
    ok(res, { deleted: true });
  })
);

// ---- Orders ----
router.get(
  "/orders",
  asyncHandler(async (req, res) => {
    const storeIds = await myStoreIds(req);
    if (!storeIds.length) return ok(res, []);
    const filter = { storeId: { $in: storeIds } };
    if (req.query.status !== undefined) {
      // Never pass a raw query value into Mongo: ?status[$ne]=Cancelled
      // parsed into an operator object and bypassed the filter.
      if (!ORDER_STATUSES.includes(req.query.status))
        throw new ApiError(400, "Invalid order status");
      filter.status = req.query.status;
    }
    const items = await (await col("orders")).find(filter).sort({ createdAt: -1 }).toArray();
    ok(res, items);
  })
);

router.patch(
  "/orders/:id/status",
  asyncHandler(async (req, res) => {
    const storeIds = await myStoreIds(req);
    if (!storeIds.length) throw new ApiError(400, "Create your store first from My Store");
    const { status } = req.body || {};
    if (!ORDER_STATUSES.includes(status)) throw new ApiError(400, "Invalid order status");
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid order id");
    const orders = await col("orders");
    const order = await orders.findOne({ _id, storeId: { $in: storeIds } });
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

    // Conditional on the status we validated: a concurrent cancel (or
    // another transition) must not be overwritten/resurrected.
    const updated = await orders.updateOne(
      { _id, storeId: { $in: storeIds }, status: order.status },
      { $set: { status }, $push: { statusHistory: { status, at: new Date() } } }
    );
    if (!updated.modifiedCount)
      throw new ApiError(409, "Order status just changed. Please refresh and try again.");
    // COD orders are collected on delivery: transaction becomes Paid too.
    if (status === "Delivered" && order.paymentMethod === "COD")
      await syncCodDelivered(order);
    ok(res, await orders.findOne({ _id }));
  })
);

module.exports = router;
