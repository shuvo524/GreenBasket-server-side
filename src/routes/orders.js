const router = require("express").Router();
const { col } = require("../config/db");
const stripe = require("../config/stripe");
const { requireAuth, requireRole } = require("../middleware/auth");
const {
  ApiError,
  asyncHandler,
  ok,
  toObjectId,
  priceBreakdown,
  orderNumber,
  isValidPhone,
  parseInteger,
} = require("../utils/helpers");
const { enrichedCart, clearCart } = require("../services/cart");
const {
  decrementStock,
  restoreStock,
  recordTransaction,
  cancelOrder,
  createStripeCheckoutSession,
} = require("../services/orders");

router.use(requireAuth);

// POST /api/orders {customerName, phone, address, paymentMethod: COD|Stripe, couponCode?}
router.post(
  "/",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const { customerName, phone, address, paymentMethod = "COD", couponCode } = req.body || {};
    if (!String(customerName || "").trim() || !String(phone || "").trim() || !String(address || "").trim())
      throw new ApiError(400, "Delivery name, contact number and address are required");
    if (!isValidPhone(phone))
      throw new ApiError(400, "Please enter a valid contact number (6-15 digits)");
    if (!["COD", "Stripe"].includes(paymentMethod))
      throw new ApiError(400, "Payment method must be COD or Stripe");
    if (paymentMethod === "Stripe" && !stripe)
      throw new ApiError(503, "Online payment is not configured yet. Please choose Cash on Delivery.");

    const cart = await enrichedCart(req.user.id);
    if (!cart.items.length) throw new ApiError(400, "Your cart is empty");
    for (const item of cart.items) {
      if (parseInteger(item.qty) === null || item.qty < 1)
        throw new ApiError(400, `Invalid quantity for ${item.name}. Please update your cart.`);
      if (item.qty > item.stock)
        throw new ApiError(400, `Only ${item.stock} unit(s) of ${item.name} available`);
    }

    let coupon = null;
    if (couponCode) {
      coupon = await (await col("coupons")).findOne({
        code: String(couponCode).trim().toUpperCase(),
      });
      if (!coupon) throw new ApiError(400, "Invalid coupon code");
    }
    const breakdown = priceBreakdown(cart.items, coupon); // validates coupon

    if (!(await decrementStock(cart.items)))
      throw new ApiError(409, "Some items just went out of stock. Please review your cart.");

    const orders = await col("orders");
    let order = {
      orderNumber: orderNumber(),
      customerId: req.user.id,
      customerName: String(customerName).trim(),
      customerEmail: req.user.email || "",
      phone: String(phone).trim(),
      address: String(address).trim(),
      storeId: cart.storeId,
      storeName: cart.storeName,
      items: cart.items.map(({ productId, name, image, unit, price, qty }) => ({
        productId,
        name,
        image,
        unit,
        price,
        qty,
      })),
      ...breakdown,
      couponCode: coupon ? coupon.code : "",
      couponCounted: false,
      paymentMethod,
      paymentStatus: "Unpaid",
      status: "Pending",
      transactionId: "",
      statusHistory: [{ status: "Pending", at: new Date() }],
      createdAt: new Date(),
    };
    try {
      const { insertedId } = await orders.insertOne(order);
      order = { ...order, _id: insertedId };
    } catch (err) {
      await restoreStock(order.items);
      throw err;
    }

    if (paymentMethod === "COD") {
      const transactionId = `COD-${order.orderNumber}`;
      await orders.updateOne({ _id: order._id }, { $set: { transactionId } });
      await recordTransaction(order, { transactionId, status: "Unpaid", method: "COD" });
      if (coupon) {
        await (await col("coupons")).updateOne({ code: coupon.code }, { $inc: { usedCount: 1 } });
        await orders.updateOne({ _id: order._id }, { $set: { couponCounted: true } });
      }
      await clearCart(req.user.id);
      return ok(res, { order: { ...order, transactionId } }, 201);
    }

    // Stripe Checkout Session (amounts in BDT paisa)
    try {
      const session = await createStripeCheckoutSession(order, req.user.email);
      await orders.updateOne({ _id: order._id }, { $set: { stripeSessionId: session.id } });
      return ok(res, { order: { ...order, stripeSessionId: session.id }, checkoutUrl: session.url }, 201);
    } catch (err) {
      await cancelOrder(order, { reason: "Payment session failed" });
      throw new ApiError(502, "Could not start online payment. Please try Cash on Delivery.");
    }
  })
);

router.get(
  "/my",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const orders = await (await col("orders"))
      .find({ customerId: req.user.id })
      .sort({ createdAt: -1 })
      .toArray();
    ok(res, orders);
  })
);

router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid order id");
    const order = await (await col("orders")).findOne({ _id });
    if (!order) throw new ApiError(404, "Order not found");
    const allowed =
      req.user.role === "admin" ||
      order.customerId === req.user.id ||
      (req.user.role === "manager" &&
        req.user.status !== "deactivated" &&
        order.storeId === req.user.storeId);
    if (!allowed) throw new ApiError(403, "You do not have permission to view this order");
    ok(res, order);
  })
);

router.patch(
  "/:id/cancel",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid order id");
    const orders = await col("orders");
    const order = await orders.findOne({ _id, customerId: req.user.id });
    if (!order) throw new ApiError(404, "Order not found");
    if (order.paymentStatus === "Paid")
      throw new ApiError(
        400,
        "This order is already paid and cannot be cancelled online. Please contact support for a refund."
      );
    if (order.status !== "Pending")
      throw new ApiError(400, "Only pending orders can be cancelled");
    const cancelled = await cancelOrder(order, { reason: "Cancelled by customer" });
    ok(res, cancelled || (await orders.findOne({ _id })));
  })
);

// POST /api/orders/:id/pay — fresh Stripe checkout for an unpaid Stripe order
router.post(
  "/:id/pay",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.id);
    if (!_id) throw new ApiError(400, "Invalid order id");
    const orders = await col("orders");
    const order = await orders.findOne({ _id, customerId: req.user.id });
    if (!order) throw new ApiError(404, "Order not found");
    if (order.paymentStatus === "Paid") throw new ApiError(400, "This order is already paid");
    if (order.status === "Cancelled") throw new ApiError(400, "A cancelled order cannot be paid");
    if (order.status === "Delivered") throw new ApiError(400, "A delivered order cannot be paid online");
    if (order.paymentMethod !== "Stripe")
      throw new ApiError(400, "Cash on Delivery orders are paid when your order arrives");
    if (!stripe)
      throw new ApiError(503, "Online payment is not configured yet. Please contact support.");
    let session;
    try {
      session = await createStripeCheckoutSession(order, req.user.email);
    } catch {
      throw new ApiError(502, "Could not start online payment. Please try again shortly.");
    }
    await orders.updateOne({ _id }, { $set: { stripeSessionId: session.id } });
    ok(res, { order: { ...order, stripeSessionId: session.id }, checkoutUrl: session.url });
  })
);

module.exports = router;
