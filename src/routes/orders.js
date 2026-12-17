const router = require("express").Router();
const { col } = require("../config/db");
const env = require("../config/env");
const stripe = require("../config/stripe");
const { requireAuth, requireRole } = require("../middleware/auth");
const {
  ApiError,
  asyncHandler,
  ok,
  toObjectId,
  priceBreakdown,
  orderNumber,
} = require("../utils/helpers");
const { enrichedCart, clearCart } = require("../services/cart");
const { decrementStock, restoreStock, recordTransaction } = require("../services/orders");

router.use(requireAuth);

// POST /api/orders {customerName, phone, address, paymentMethod: COD|Stripe, couponCode?}
router.post(
  "/",
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const { customerName, phone, address, paymentMethod = "COD", couponCode } = req.body || {};
    if (!customerName?.trim() || !phone?.trim() || !address?.trim())
      throw new ApiError(400, "Delivery name, contact number and address are required");
    if (!["COD", "Stripe"].includes(paymentMethod))
      throw new ApiError(400, "Payment method must be COD or Stripe");
    if (paymentMethod === "Stripe" && !stripe)
      throw new ApiError(503, "Online payment is not configured yet. Please choose Cash on Delivery.");

    const cart = await enrichedCart(req.user.id);
    if (!cart.items.length) throw new ApiError(400, "Your cart is empty");
    for (const item of cart.items)
      if (item.qty > item.stock)
        throw new ApiError(400, `Only ${item.stock} unit(s) of ${item.name} available`);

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
      customerName: customerName.trim(),
      phone: phone.trim(),
      address: address.trim(),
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
      let discounts;
      if (order.discount > 0) {
        const stripeCoupon = await stripe.coupons.create({
          amount_off: Math.round(order.discount * 100),
          currency: "bdt",
          duration: "once",
          name: order.couponCode || "GreenBasket discount",
        });
        discounts = [{ coupon: stripeCoupon.id }];
      }
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["card"],
        customer_email: req.user.email,
        line_items: [
          ...order.items.map((i) => ({
            quantity: i.qty,
            price_data: {
              currency: "bdt",
              unit_amount: Math.round(i.price * 100),
              product_data: { name: `${i.name} (${i.unit})` },
            },
          })),
          ...(order.deliveryCharge > 0
            ? [{ quantity: 1, price_data: { currency: "bdt", unit_amount: Math.round(order.deliveryCharge * 100), product_data: { name: "Delivery charge" } } }]
            : []),
        ],
        discounts,
        metadata: { orderId: String(order._id), orderNumber: order.orderNumber },
        success_url: `${env.clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.clientUrl}/payment/cancel?order=${order.orderNumber}`,
      });
      await orders.updateOne({ _id: order._id }, { $set: { stripeSessionId: session.id } });
      return ok(res, { order, checkoutUrl: session.url }, 201);
    } catch (err) {
      await restoreStock(order.items);
      await orders.updateOne(
        { _id: order._id },
        { $set: { status: "Cancelled", cancelReason: "Payment session failed" } }
      );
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
      (req.user.role === "manager" && order.storeId === req.user.storeId);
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
    if (order.status !== "Pending")
      throw new ApiError(400, "Only pending orders can be cancelled");
    await orders.updateOne(
      { _id },
      {
        $set: { status: "Cancelled" },
        $push: { statusHistory: { status: "Cancelled", at: new Date() } },
      }
    );
    await restoreStock(order.items);
    ok(res, await orders.findOne({ _id }));
  })
);

module.exports = router;
