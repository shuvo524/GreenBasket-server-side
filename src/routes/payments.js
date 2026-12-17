const express = require("express");
const router = express.Router();
const { col } = require("../config/db");
const env = require("../config/env");
const stripe = require("../config/stripe");
const { requireAuth, requireRole } = require("../middleware/auth");
const { ApiError, asyncHandler, ok, toObjectId } = require("../utils/helpers");
const { markOrderPaid } = require("../services/orders");

// POST /api/payments/webhook — raw body, signature verified (mounted before JSON parser)
router.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  asyncHandler(async (req, res) => {
    if (!stripe || !env.stripeWebhookSecret)
      throw new ApiError(503, "Stripe webhook is not configured");
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        env.stripeWebhookSecret
      );
    } catch {
      throw new ApiError(400, "Invalid webhook signature");
    }
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const orderId = toObjectId(session.metadata?.orderId);
      if (orderId && session.payment_status === "paid") {
        const order = await (await col("orders")).findOne({ _id: orderId });
        if (order) await markOrderPaid(order, session.payment_intent || session.id);
      }
    }
    res.json({ received: true });
  })
);

// GET /api/payments/verify/:sessionId — success-page fallback if webhook is slow
router.get(
  "/verify/:sessionId",
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    if (!stripe) throw new ApiError(503, "Online payment is not configured");
    const session = await stripe.checkout.sessions.retrieve(req.params.sessionId);
    const orderId = toObjectId(session.metadata?.orderId);
    if (!orderId) throw new ApiError(404, "Order not found for this payment session");
    let order = await (await col("orders")).findOne({ _id: orderId });
    if (!order || order.customerId !== req.user.id) throw new ApiError(404, "Order not found");
    if (session.payment_status === "paid")
      order = await markOrderPaid(order, session.payment_intent || session.id);
    ok(res, { order, paymentStatus: order.paymentStatus });
  })
);

module.exports = router;
