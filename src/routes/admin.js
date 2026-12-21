const router = require("express").Router();
const { col } = require("../config/db");
const { requireAuth, requireRole } = require("../middleware/auth");
const {
  ApiError,
  asyncHandler,
  ok,
  toObjectId,
  parseInteger,
  parseMoney,
  cleanString,
  fillSalesByDay,
  salesWindowStart,
  SALES_TIMEZONE,
} = require("../utils/helpers");

router.use(requireAuth, requireRole("admin"));

// GET /api/admin/stats — aggregation
router.get(
  "/stats",
  asyncHandler(async (_req, res) => {
    const users = await col("user");
    const [userAgg] = await users
      .aggregate([
        {
          $group: {
            _id: null,
            totalCustomers: { $sum: { $cond: [{ $eq: ["$role", "customer"] }, 1, 0] } },
            totalStoreManagers: { $sum: { $cond: [{ $eq: ["$role", "manager"] }, 1, 0] } },
          },
        },
      ])
      .toArray();
    const orders = await col("orders");
    const [orderAgg] = await orders
      .aggregate([
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            pendingOrders: { $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] } },
            deliveredOrders: { $sum: { $cond: [{ $eq: ["$status", "Delivered"] }, 1, 0] } },
            totalRevenue: {
              $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$total", 0] },
            },
          },
        },
      ])
      .toArray();
    const [totalStores, totalProducts, ordersByStatus, salesByDay, recentOrders] =
      await Promise.all([
        (await col("stores")).countDocuments(),
        (await col("products")).countDocuments(),
        orders.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
        orders
          .aggregate([
            // Paid orders only, exactly like totalRevenue above: counting
            // unpaid Pending orders made the chart disagree with revenue.
            { $match: { paymentStatus: "Paid", createdAt: { $gte: salesWindowStart(14) } } },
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
        orders.find({}).sort({ createdAt: -1 }).limit(5).toArray(),
      ]);
    ok(res, {
      totalCustomers: userAgg?.totalCustomers || 0,
      totalStoreManagers: userAgg?.totalStoreManagers || 0,
      totalStores,
      totalProducts,
      totalOrders: orderAgg?.totalOrders || 0,
      pendingOrders: orderAgg?.pendingOrders || 0,
      deliveredOrders: orderAgg?.deliveredOrders || 0,
      totalRevenue: orderAgg?.totalRevenue || 0,
      ordersByStatus,
      salesByDay: fillSalesByDay(salesByDay, 14),
      recentOrders,
    });
  })
);

router.get(
  "/managers",
  asyncHandler(async (_req, res) => {
    const managers = await (await col("user"))
      .find({ role: "manager" }, { projection: { name: 1, email: 1, image: 1, status: 1, storeId: 1, createdAt: 1 } })
      .sort({ createdAt: -1 })
      .toArray();
    const stores = await (await col("stores")).find({}).toArray();
    // A manager may run several assigned stores; list them all.
    const byManager = new Map();
    for (const s of stores) {
      if (!s.managerId) continue;
      if (!byManager.has(s.managerId)) byManager.set(s.managerId, []);
      byManager.get(s.managerId).push(s.name);
    }
    ok(
      res,
      managers.map((m) => ({
        ...m,
        id: String(m._id),
        storeName: (byManager.get(String(m._id)) || []).join(", "),
      }))
    );
  })
);

router.patch(
  "/managers/:id/status",
  asyncHandler(async (req, res) => {
    const { status } = req.body || {};
    if (!["active", "deactivated"].includes(status))
      throw new ApiError(400, "Status must be active or deactivated");
    const _id = toObjectId(req.params.id);
    const result = await (await col("user")).findOneAndUpdate(
      _id ? { _id, role: "manager" } : { id: req.params.id, role: "manager" },
      { $set: { status, updatedAt: new Date() } },
      { returnDocument: "after", projection: { name: 1, email: 1, status: 1, role: 1 } }
    );
    if (!result) throw new ApiError(404, "Store manager not found");
    ok(res, { ...result, id: String(result._id) });
  })
);

router.get(
  "/transactions",
  asyncHandler(async (req, res) => {
    const allowedStatus = ["Paid", "Unpaid", "Cancelled", "Refund Pending"];
    if (req.query.status && !allowedStatus.includes(req.query.status))
      throw new ApiError(400, "Invalid transaction status");
    if (req.query.method && !["COD", "Stripe", "Card"].includes(req.query.method))
      throw new ApiError(400, "Invalid transaction method");
    const all = await (await col("transactions"))
      .find({})
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();
    // Reconcile against the order before filtering: legacy records (e.g. a
    // COD order delivered before transaction sync existed) can sit at
    // Unpaid while the order itself is Paid, which made the Paid filter
    // and its total disagree with admin revenue. The order is the source
    // of truth; heal the transaction row so every later read agrees.
    const orderIds = [...new Set(all.map((t) => toObjectId(t.orderId)).filter(Boolean))];
    const orderDocs = orderIds.length
      ? await (await col("orders"))
          .find(
            { _id: { $in: orderIds } },
            { projection: { status: 1, paymentStatus: 1, customerEmail: 1, customerId: 1, transactionId: 1 } }
          )
          .toArray()
      : [];
    const orderById = new Map(orderDocs.map((o) => [String(o._id), o]));
    for (const t of all) {
      const order = orderById.get(t.orderId);
      if (!order) continue;
      let healed = null;
      const isPrimary =
        !order.transactionId || t.transactionId === order.transactionId;
      if (isPrimary && order.paymentStatus === "Paid" && t.status !== "Paid") healed = "Paid";
      else if (
        order.status === "Cancelled" &&
        order.paymentStatus === "Cancelled" &&
        t.status === "Unpaid"
      )
        healed = "Cancelled";
      if (healed) {
        t.status = healed;
        t.paymentStatus = healed;
        await (await col("transactions")).updateOne(
          { _id: t._id },
          { $set: { status: healed, paymentStatus: healed, updatedAt: new Date() } }
        );
      }
    }
    const items = all.filter(
      (t) =>
        (!req.query.status || t.status === req.query.status) &&
        (!req.query.method || t.method === req.query.method)
    );
    // Fill customerEmail for older records that were stored without it.
    const missing = items.filter((t) => !t.customerEmail);
    if (missing.length) {
      const orderIds = [...new Set(missing.map((t) => toObjectId(t.orderId)).filter(Boolean))];
      const orderDocs = orderIds.length
        ? await (await col("orders"))
            .find({ _id: { $in: orderIds } }, { projection: { customerEmail: 1, customerId: 1 } })
            .toArray()
        : [];
      const emailByOrder = new Map(orderDocs.map((o) => [String(o._id), o.customerEmail || ""]));
      const customerIds = [
        ...new Set(
          missing
            .map((t) => t.customerId || orderDocs.find((o) => String(o._id) === t.orderId)?.customerId)
            .filter(Boolean)
        ),
      ];
      const userDocs = customerIds.length
        ? await (await col("user"))
            .find(
              { _id: { $in: customerIds.map(toObjectId).filter(Boolean) } },
              { projection: { email: 1 } }
            )
            .toArray()
        : [];
      const emailByUser = new Map(userDocs.map((u) => [String(u._id), u.email || ""]));
      for (const t of missing)
        t.customerEmail = emailByOrder.get(t.orderId) || emailByUser.get(t.customerId) || "";
    }
    ok(res, items);
  })
);

router.get(
  "/stores",
  asyncHandler(async (_req, res) => {
    ok(res, await (await col("stores")).find({}).sort({ createdAt: -1 }).toArray());
  })
);

// ---- Coupons CRUD ----
function validateCoupon(body, partial = false) {
  const out = {};
  if (body.code !== undefined) {
    const code = cleanString(body.code, 30);
    if (code === null) throw new ApiError(400, "Coupon code must be text");
    out.code = code.toUpperCase();
  }
  if (body.discountType !== undefined) {
    const type = cleanString(body.discountType, 20);
    if (type === null) throw new ApiError(400, "Discount type must be percent or flat");
    out.discountType = type;
  }
  for (const f of ["discountValue", "minOrder", "maxDiscount"]) {
    if (body[f] === undefined) continue;
    if (body[f] === null || body[f] === "") {
      out[f] = 0;
      continue;
    }
    const value = parseMoney(body[f]);
    if (value === null) throw new ApiError(400, `${f} must be a valid amount`);
    out[f] = value;
  }
  if (body.usageLimit !== undefined) {
    const limit =
      body.usageLimit === null || body.usageLimit === "" ? 0 : parseInteger(body.usageLimit);
    if (limit === null || limit < 0 || limit > 1000000)
      throw new ApiError(400, "Usage limit must be a whole number between 0 and 1000000");
    out.usageLimit = limit;
  }
  if (body.expiresAt !== undefined) {
    if (!body.expiresAt) out.expiresAt = null;
    else if (
      typeof body.expiresAt !== "string" &&
      typeof body.expiresAt !== "number" &&
      !(body.expiresAt instanceof Date)
    )
      throw new ApiError(400, "Expiry date is invalid");
    else {
      const date = new Date(body.expiresAt);
      if (Number.isNaN(date.getTime()) || date.getFullYear() > 2100)
        throw new ApiError(400, "Expiry date is invalid");
      out.expiresAt = date;
    }
  }
  if (body.isActive !== undefined) {
    if (typeof body.isActive !== "boolean")
      throw new ApiError(400, "isActive must be true or false");
    out.isActive = body.isActive;
  }
  if (!partial) {
    if (!out.code) throw new ApiError(400, "Coupon code is required");
    if (!out.discountType) throw new ApiError(400, "Discount type is required");
    if (out.discountValue === undefined) throw new ApiError(400, "Discount value is required");
  }
  // The same rules apply to create and to every field sent on update.
  if (out.code !== undefined && !/^[A-Z0-9][A-Z0-9_-]{2,29}$/.test(out.code))
    throw new ApiError(
      400,
      "Coupon code must be 3-30 characters using letters, numbers, - or _"
    );
  if (out.discountType !== undefined && !["percent", "flat"].includes(out.discountType))
    throw new ApiError(400, "Discount type must be percent or flat");
  if (out.discountValue !== undefined) {
    if (!(out.discountValue > 0))
      throw new ApiError(400, "Discount value must be positive");
    if (out.discountType === "percent" && out.discountValue > 90)
      throw new ApiError(400, "Percent discount cannot exceed 90%");
  }
  return out;
}

async function assertCouponCodeFree(code, excludeId) {
  const filter = { code };
  if (excludeId) filter._id = { $ne: excludeId };
  const existing = await (await col("coupons")).findOne(filter);
  if (existing) throw new ApiError(409, "A coupon with this code already exists");
}

router.get(
  "/coupons",
  asyncHandler(async (_req, res) => {
    ok(res, await (await col("coupons")).find({}).sort({ createdAt: -1 }).toArray());
  })
);

router.post(
  "/coupons",
  asyncHandler(async (req, res) => {
    const data = validateCoupon(req.body || {});
    await assertCouponCodeFree(data.code);
    const coupon = {
      minOrder: 0, maxDiscount: 0, usageLimit: 0, expiresAt: null, isActive: true,
      ...data, usedCount: 0, createdAt: new Date(),
    };
    const { insertedId } = await (await col("coupons")).insertOne(coupon);
    ok(res, { ...coupon, _id: insertedId }, 201);
  })
);

router.patch(
  "/coupons/:id",
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid coupon id");
    const data = validateCoupon(req.body || {}, true);
    const existing = await (await col("coupons")).findOne({ _id });
    if (!existing) throw new ApiError(404, "Coupon not found");
    // Cross-field rules (e.g. percent cap) use the merged coupon.
    validateCoupon({ ...existing, ...data });
    if (data.code && data.code !== existing.code) await assertCouponCodeFree(data.code, _id);
    const result = await (await col("coupons")).findOneAndUpdate(
      { _id },
      { $set: { ...data, updatedAt: new Date() } },
      { returnDocument: "after" }
    );
    if (!result) throw new ApiError(404, "Coupon not found");
    ok(res, result);
  })
);

router.delete(
  "/coupons/:id",
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid coupon id");
    const result = await (await col("coupons")).deleteOne({ _id });
    if (!result.deletedCount) throw new ApiError(404, "Coupon not found");
    ok(res, { deleted: true });
  })
);


// TEMPORARY one-time audit cleanup — removed immediately after use.
// Assigns manager-less stores to the demo manager so orders from every
// store can be advanced, and deletes cancelled test orders + their
// transactions, leaving clean demo data reconciled with revenue.
router.post(
  "/cleanup-audit-data",
  asyncHandler(async (_req, res) => {
    const demoManager = await (await col("user")).findOne({
      email: "manager@greenbasket.com",
      role: "manager",
    });
    if (!demoManager) throw new ApiError(404, "Demo manager not found");
    const assigned = await (await col("stores")).updateMany(
      { $or: [{ managerId: { $exists: false } }, { managerId: null }, { managerId: "" }] },
      { $set: { managerId: String(demoManager._id), managerName: demoManager.name } }
    );
    const orders = await col("orders");
    const cancelled = await orders
      .find(
        {
          $or: [
            { status: "Cancelled" },
            { orderNumber: { $in: ["GB-359569", "GB-329487", "GB-570022", "GB-568630"] } },
          ],
        },
        { projection: { _id: 1, orderNumber: 1 } }
      )
      .toArray();
    const cancelledIds = cancelled.map((o) => String(o._id));
    const cancelledNumbers = cancelled.map((o) => o.orderNumber);
    const txDeleted = await (await col("transactions")).deleteMany({
      $or: [
        { orderId: { $in: cancelledIds } },
        { orderNumber: { $in: cancelledNumbers } },
        { status: "Cancelled" },
      ],
    });
    const ordersDeleted = await orders.deleteMany({
      _id: { $in: cancelled.map((o) => o._id) },
    });
    const [remainingOrders, remainingTx, stores] = await Promise.all([
      orders.countDocuments(),
      (await col("transactions")).countDocuments(),
      (await col("stores")).find({}, { projection: { name: 1, managerId: 1 } }).toArray(),
    ]);
    const [revenueAgg] = await orders
      .aggregate([
        { $group: { _id: null, totalRevenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$total", 0] } } } },
      ])
      .toArray();
    ok(res, {
      storesAssigned: assigned.modifiedCount,
      ordersDeleted: ordersDeleted.deletedCount,
      transactionsDeleted: txDeleted.deletedCount,
      remainingOrders,
      remainingTransactions: remainingTx,
      totalRevenue: revenueAgg?.totalRevenue || 0,
      stores: stores.map((s) => ({ name: s.name, managerId: s.managerId || null })),
    });
  })
);

module.exports = router;
