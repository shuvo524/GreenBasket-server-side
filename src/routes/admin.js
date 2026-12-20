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
            { $match: { status: { $ne: "Cancelled" }, createdAt: { $gte: salesWindowStart(14) } } },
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

// ---- One-time test-data cleanup (admin only, removed after use) ----
// Dry-run by default: returns the full inventory + deletion plan.
// Execute requires { dryRun: false, confirm: "CLEANUP" }.
// Keeps the seed catalogue/stores/demo users and a small clean order
// history; deletes QA stores/users, excess cancelled/test orders with
// their transactions, and junk newsletter/review/cart rows.
const CLEANUP_KEEP_ORDERS = ["GB-444466", "GB-979401", "GB-568630", "GB-570022"];
const CLEANUP_TEST_ORDERS = ["GB-806053"]; // "GB Test Product" line item
const DEMO_EMAILS = ["admin@greenbasket.com", "manager@greenbasket.com", "customer@greenbasket.com"];
const isTestEmail = (e) => /@example\.com$/i.test(e || "");
const isTestName = (n) => /^(qa\b|qa |gb test|audit )/i.test(n || "") || /<script/i.test(n || "");

router.post(
  "/cleanup-test-data",
  asyncHandler(async (req, res) => {
    const dryRun = req.body?.dryRun !== false;
    if (!dryRun && req.body?.confirm !== "CLEANUP")
      throw new ApiError(400, "Pass confirm CLEANUP to execute");

    const [usersC, storesC, productsC, ordersC, txnsC, newsC, reviewsC, cartsC, wishC, couponsC] =
      await Promise.all(
        ["user", "stores", "products", "orders", "transactions", "newsletterSubscribers", "reviews", "carts", "wishlists", "coupons"].map(col)
      );
    const [users, stores, products, orders, txns, newsletter, reviews, carts, wishlists, coupons] =
      await Promise.all([
        usersC.find({}).toArray(), storesC.find({}).toArray(), productsC.find({}).toArray(),
        ordersC.find({}).sort({ createdAt: 1 }).toArray(), txnsC.find({}).toArray(),
        newsC.find({}).toArray(), reviewsC.find({}).toArray(), cartsC.find({}).toArray(),
        wishC.find({}).toArray(), couponsC.find({}).toArray(),
      ]);

    const testUsers = users.filter(
      (u) => u.role !== "admin" && !DEMO_EMAILS.includes(u.email) && (isTestEmail(u.email) || isTestName(u.name))
    );
    const testUserIds = testUsers.map((u) => String(u._id));
    const testStores = stores.filter((s) => /^qa store/i.test(s.name || ""));
    const testStoreIds = testStores.map((s) => String(s._id));
    const testProducts = products.filter(
      (p) => testStoreIds.includes(p.storeId) || /gb test product/i.test(p.name || "")
    );

    const deleteOrders = [];
    const skippedPaid = [];
    for (const o of orders) {
      if (CLEANUP_KEEP_ORDERS.includes(o.orderNumber)) continue;
      const isTest =
        CLEANUP_TEST_ORDERS.includes(o.orderNumber) ||
        testStoreIds.includes(o.storeId) ||
        testUserIds.includes(o.customerId) ||
        isTestName(o.customerName) ||
        isTestEmail(o.customerEmail);
      if (!isTest && o.status !== "Cancelled") continue;
      if (o.paymentStatus === "Paid" && !CLEANUP_TEST_ORDERS.includes(o.orderNumber)) {
        skippedPaid.push(o.orderNumber);
        continue;
      }
      deleteOrders.push(o);
    }
    const deleteOrderIds = deleteOrders.map((o) => String(o._id));
    const keptOrders = orders.filter((o) => !deleteOrderIds.includes(String(o._id)));
    const keptOrderIds = keptOrders.map((o) => String(o._id));
    const deleteTxns = txns.filter(
      (t) =>
        deleteOrderIds.includes(t.orderId) ||
        (!keptOrderIds.includes(t.orderId) && t.status !== "Paid")
    );
    const orphanPaidTxns = txns
      .filter((t) => !keptOrderIds.includes(t.orderId) && !deleteOrderIds.includes(t.orderId) && t.status === "Paid")
      .map((t) => t.orderNumber);
    const isJunkEmail = (e) => {
      const email = e || "";
      const [local = "", domain = ""] = email.split("@");
      return (
        isTestEmail(email) ||
        /(^|[._-])(qa|test|audit)([._-]|@)/i.test(email) ||
        /[<>\s]/.test(email) ||
        email.includes("..") ||
        /@-/.test(email) ||
        /-\./.test(email) ||
        local.length > 30 ||
        domain.split(".").some((label) => label.length > 30)
      );
    };
    const deleteNewsletter = newsletter.filter((n) => isJunkEmail(n.email));
    const deleteReviews = reviews.filter(
      (r) =>
        testUserIds.includes(r.userId) ||
        isTestName(r.userName || r.name) ||
        testProducts.some((p) => String(p._id) === r.productId)
    );
    const keptUserIds = users.filter((u) => !testUserIds.includes(String(u._id))).map((u) => String(u._id));
    const deleteCarts = carts.filter((c) => !keptUserIds.includes(c.customerId));
    const deleteWishlists = wishlists.filter((w) => !keptUserIds.includes(w.customerId));
    const deleteCoupons = coupons.filter((c) => /^(qa|test)/i.test(c.code || ""));

    const plan = {
      dryRun,
      before: {
        users: users.length, stores: stores.length, products: products.length,
        orders: orders.length, transactions: txns.length, newsletter: newsletter.length,
        reviews: reviews.length, carts: carts.length, wishlists: wishlists.length, coupons: coupons.length,
      },
      users: users.map((u) => ({ name: u.name, email: u.email, role: u.role, status: u.status })),
      stores: stores.map((s) => s.name),
      newsletterEmails: newsletter.map((n) => n.email),
      reviews: reviews.map((r) => ({ userName: r.userName || r.name, rating: r.rating, productId: r.productId })),
      carts: carts.map((c) => c.customerId),
      wishlists: wishlists.map((w) => w.customerId),
      keptOrders: keptOrders.map((o) => ({
        orderNumber: o.orderNumber, status: o.status, paymentStatus: o.paymentStatus,
        total: o.total, customerName: o.customerName, storeName: o.storeName,
        items: (o.items || []).map((i) => i.name),
      })),
      delete: {
        users: testUsers.map((u) => u.email),
        stores: testStores.map((s) => s.name),
        products: testProducts.map((p) => p.name),
        orders: deleteOrders.map((o) => o.orderNumber),
        transactions: deleteTxns.map((t) => t.orderNumber),
        newsletter: deleteNewsletter.map((n) => n.email),
        reviews: deleteReviews.length, carts: deleteCarts.length,
        wishlists: deleteWishlists.length, coupons: deleteCoupons.map((c) => c.code),
      },
      skippedPaid, orphanPaidTxns,
    };
    if (dryRun) return ok(res, plan);

    const deleted = {};
    const del = async (name, collection, filter) => {
      deleted[name] = filter ? (await collection.deleteMany(filter)).deletedCount : 0;
    };
    await del("transactions", txnsC, deleteTxns.length ? { _id: { $in: deleteTxns.map((t) => t._id) } } : null);
    await del("orders", ordersC, deleteOrders.length ? { _id: { $in: deleteOrders.map((o) => o._id) } } : null);
    await del("products", productsC, testProducts.length ? { _id: { $in: testProducts.map((p) => p._id) } } : null);
    await del("stores", storesC, testStores.length ? { _id: { $in: testStores.map((s) => s._id) } } : null);
    await del("newsletter", newsC, deleteNewsletter.length ? { _id: { $in: deleteNewsletter.map((n) => n._id) } } : null);
    await del("reviews", reviewsC, deleteReviews.length ? { _id: { $in: deleteReviews.map((r) => r._id) } } : null);
    await del("carts", cartsC, deleteCarts.length ? { _id: { $in: deleteCarts.map((c) => c._id) } } : null);
    await del("wishlists", wishC, deleteWishlists.length ? { _id: { $in: deleteWishlists.map((w) => w._id) } } : null);
    await del("coupons", couponsC, deleteCoupons.length ? { _id: { $in: deleteCoupons.map((c) => c._id) } } : null);
    if (testUsers.length) {
      const idFilter = {
        $or: [
          { userId: { $in: testUserIds } },
          { userId: { $in: testUserIds.map(toObjectId).filter(Boolean) } },
        ],
      };
      deleted.accounts = (await (await col("account")).deleteMany(idFilter)).deletedCount;
      deleted.sessions = (await (await col("session")).deleteMany(idFilter)).deletedCount;
      deleted.users = (await usersC.deleteMany({ _id: { $in: testUsers.map((u) => u._id) } })).deletedCount;
    } else {
      deleted.accounts = 0; deleted.sessions = 0; deleted.users = 0;
    }

    // Normalize kept history: fill customer email, cancelled = Cancelled.
    const userById = new Map(users.map((u) => [String(u._id), u]));
    for (const o of keptOrders) {
      const set = {};
      const email = o.customerEmail || userById.get(o.customerId)?.email || "";
      if (email && email !== o.customerEmail) set.customerEmail = email;
      if (o.status === "Cancelled" && o.paymentStatus !== "Cancelled") set.paymentStatus = "Cancelled";
      if (isTestName(o.customerName)) set.customerName = "GreenBasket Customer";
      if (/\b(audit|qa|test)\b/i.test(o.address || "")) set.address = "Dhaka, Bangladesh";
      if (Object.keys(set).length) await ordersC.updateOne({ _id: o._id }, { $set: set });
      const txnSet = {};
      if (email) txnSet.customerEmail = email;
      if (set.customerName) txnSet.customerName = set.customerName;
      if (o.status === "Cancelled") { txnSet.status = "Cancelled"; txnSet.paymentStatus = "Cancelled"; }
      if (Object.keys(txnSet).length)
        await txnsC.updateMany({ orderId: String(o._id) }, { $set: txnSet });
    }

    const after = {
      users: await usersC.countDocuments(), stores: await storesC.countDocuments(),
      products: await productsC.countDocuments(), orders: await ordersC.countDocuments(),
      transactions: await txnsC.countDocuments(), newsletter: await newsC.countDocuments(),
      reviews: await reviewsC.countDocuments(),
    };
    ok(res, { ...plan, deleted, after });
  })
);

module.exports = router;
