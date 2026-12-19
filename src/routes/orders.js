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
  cleanString,
  personNameError,
} = require("../utils/helpers");
const {
  enrichedCart,
  clearCart,
  acquireCheckoutLock,
  releaseCheckoutLock,
} = require("../services/cart");
const {
  decrementStock,
  restoreStock,
  recordTransaction,
  cancelOrder,
  claimCoupon,
  releaseCouponClaim,
  createStripeCheckoutSession,
} = require("../services/orders");
const { rateLimit, byUser } = require("../middleware/rateLimit");

router.use(requireAuth);

// POST /api/orders {customerName, phone, address, paymentMethod: COD|Stripe, couponCode?}
// Prices/totals are always recomputed server-side from the cart; any
// price/total fields in the body are ignored.
router.post(
  "/",
  requireRole("customer"),
  rateLimit({ scope: "order-create", limit: 20, keyFn: byUser }),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const customerName = cleanString(body.customerName, 100);
    const phone = cleanString(body.phone, 20);
    const address = cleanString(body.address, 500);
    const paymentMethod = body.paymentMethod;
    // Same rules as the checkout form, enforced server-side: delivery
    // name 2-100 chars (no markup), full address at least 10 chars,
    // and paymentMethod is required — no silent COD default.
    if (personNameError(customerName))
      throw new ApiError(400, "Delivery name must be between 2 and 100 characters");
    if (!phone || !isValidPhone(phone))
      throw new ApiError(400, "Please enter a valid contact number (6-15 digits)");
    if (!address || address.length < 10)
      throw new ApiError(400, "Please enter your full delivery address (at least 10 characters)");
    if (!["COD", "Stripe"].includes(paymentMethod))
      throw new ApiError(400, "Payment method is required and must be COD or Stripe");
    if (paymentMethod === "Stripe" && !stripe)
      throw new ApiError(503, "Online payment is not configured yet. Please choose Cash on Delivery.");
    let couponCode = "";
    if (body.couponCode !== undefined && body.couponCode !== null && body.couponCode !== "") {
      couponCode = cleanString(body.couponCode, 30);
      if (!couponCode) throw new ApiError(400, "Invalid coupon code");
      couponCode = couponCode.toUpperCase();
    }

    // One checkout at a time per cart (double-submit / duplicate orders).
    const lockToken = await acquireCheckoutLock(req.user.id);
    if (!lockToken)
      throw new ApiError(409, "Checkout is already in progress. Please wait a moment.");
    let coupon = null;
    let couponClaimed = false;
    try {
      const cart = await enrichedCart(req.user.id);
      if (!cart.items.length) throw new ApiError(400, "Your cart is empty");
      for (const item of cart.items) {
        if (parseInteger(item.qty) === null || item.qty < 1)
          throw new ApiError(400, `Invalid quantity for ${item.name}. Please update your cart.`);
        if (item.qty > item.stock)
          throw new ApiError(400, `Only ${item.stock} unit(s) of ${item.name} available`);
      }

      if (couponCode) {
        coupon = await (await col("coupons")).findOne({ code: couponCode });
        if (!coupon) throw new ApiError(400, "Invalid coupon code");
      }
      const breakdown = priceBreakdown(cart.items, coupon); // validates coupon

      // Reserve the coupon use atomically before creating the order, so
      // concurrent orders cannot exceed its usage limit and unpaid
      // Stripe orders cannot reuse a limited coupon.
      if (coupon) {
        couponClaimed = await claimCoupon(coupon);
        if (!couponClaimed)
          throw new ApiError(400, "This coupon has reached its usage limit");
      }

      if (!(await decrementStock(cart.items))) {
        if (couponClaimed) await releaseCouponClaim(coupon);
        couponClaimed = false;
        throw new ApiError(409, "Some items just went out of stock. Please review your cart.");
      }

      const orders = await col("orders");
      let order = {
        orderNumber: orderNumber(),
        customerId: req.user.id,
        customerName,
        customerEmail: req.user.email || "",
        phone,
        address,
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
        couponCounted: couponClaimed,
        paymentMethod,
        paymentStatus: "Unpaid",
        status: "Pending",
        transactionId: "",
        statusHistory: [{ status: "Pending", at: new Date() }],
        createdAt: new Date(),
      };
      try {
        // orderNumber is unique-indexed; regenerate on the rare collision
        // instead of failing the customer's checkout.
        for (let attempt = 0; ; attempt++) {
          try {
            const { insertedId } = await orders.insertOne(order);
            order = { ...order, _id: insertedId };
            break;
          } catch (err) {
            const isOrderNumberCollision =
              err?.code === 11000 &&
              (err?.keyPattern?.orderNumber || /orderNumber/.test(err?.message || ""));
            if (!isOrderNumberCollision || attempt >= 4) throw err;
            order = { ...order, orderNumber: orderNumber() };
          }
        }
      } catch (err) {
        await restoreStock(order.items);
        if (couponClaimed) await releaseCouponClaim(coupon);
        couponClaimed = false;
        throw err;
      }

      if (paymentMethod === "COD") {
        const transactionId = `COD-${order.orderNumber}`;
        await orders.updateOne({ _id: order._id }, { $set: { transactionId } });
        await recordTransaction(order, { transactionId, status: "Unpaid", method: "COD" });
        await clearCart(req.user.id);
        return ok(res, { order: { ...order, transactionId } }, 201);
      }

      // Stripe Checkout Session (amounts in BDT paisa). The coupon use
      // stays reserved while the order is pending; cancelling/expiring
      // the order releases it.
      try {
        const session = await createStripeCheckoutSession(order, req.user.email);
        await orders.updateOne({ _id: order._id }, { $set: { stripeSessionId: session.id } });
        return ok(res, { order: { ...order, stripeSessionId: session.id }, checkoutUrl: session.url }, 201);
      } catch (err) {
        await cancelOrder(order, { reason: "Payment session failed" });
        throw new ApiError(502, "Could not start online payment. Please try Cash on Delivery.");
      }
    } finally {
      await releaseCheckoutLock(req.user.id, lockToken);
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
    // Expire any open Stripe session first so it cannot be paid after
    // cancellation (best effort; a late payment is flagged for refund).
    if (stripe && order.stripeSessionId) {
      try {
        const session = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
        if (session.status === "open") await stripe.checkout.sessions.expire(session.id);
      } catch {}
    }
    const cancelled = await cancelOrder(order, {
      reason: "Cancelled by customer",
      fromStatuses: ["Pending"],
      requireUnpaid: true,
    });
    if (!cancelled) {
      const fresh = await orders.findOne({ _id });
      if (fresh?.paymentStatus === "Paid")
        throw new ApiError(
          400,
          "This order is already paid and cannot be cancelled online. Please contact support for a refund."
        );
      throw new ApiError(400, "Only pending orders can be cancelled");
    }
    ok(res, cancelled);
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
    // Expire the previous open session so the customer cannot pay two
    // live sessions for the same order.
    if (order.stripeSessionId) {
      try {
        const previous = await stripe.checkout.sessions.retrieve(order.stripeSessionId);
        if (previous.status === "open" && previous.payment_status !== "paid")
          await stripe.checkout.sessions.expire(previous.id);
      } catch {}
    }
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
