const router = require("express").Router();
const { col } = require("../config/db");
const { requireAuth, requireRole } = require("../middleware/auth");
const { ApiError, asyncHandler, ok, toObjectId } = require("../utils/helpers");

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
            { $match: { status: { $ne: "Cancelled" } } },
            {
              $group: {
                _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
                sales: { $sum: "$total" },
                orders: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
            { $limit: 14 },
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
      salesByDay,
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
    const byManager = new Map(stores.map((s) => [s.managerId, s]));
    ok(
      res,
      managers.map((m) => ({
        ...m,
        id: String(m._id),
        storeName: byManager.get(String(m._id))?.name || "",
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
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.method) filter.method = req.query.method;
    const items = await (await col("transactions"))
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();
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
  if (body.code !== undefined) out.code = String(body.code).trim().toUpperCase();
  if (body.discountType !== undefined) out.discountType = body.discountType;
  for (const f of ["discountValue", "minOrder", "maxDiscount", "usageLimit"])
    if (body[f] !== undefined) out[f] = Number(body[f]);
  if (body.expiresAt !== undefined) out.expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
  if (body.isActive !== undefined) out.isActive = Boolean(body.isActive);
  if (!partial) {
    if (!out.code) throw new ApiError(400, "Coupon code is required");
    if (!["percent", "flat"].includes(out.discountType))
      throw new ApiError(400, "Discount type must be percent or flat");
    if (!(out.discountValue > 0)) throw new ApiError(400, "Discount value must be positive");
    if (out.discountType === "percent" && out.discountValue > 90)
      throw new ApiError(400, "Percent discount cannot exceed 90%");
  }
  return out;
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

module.exports = router;
