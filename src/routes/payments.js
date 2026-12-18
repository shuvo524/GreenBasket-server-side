const express = require("express");
const router = express.Router();
const { col } = require("../config/db");
const env = require("../config/env");
const stripe = require("../config/stripe");
const { requireAuth, requireRole } = require("../middleware/auth");
const { ApiError, asyncHandler, ok, toObjectId } = require("../utils/helpers");
const { markOrderPaid, cancelOrder } = require("../services/orders");

async function orderForSession(session) {
  const orderId = toObjectId(session.metadata?.orderId);
  if (!orderId) return null;
  return (await col("orders")).findOne({ _id: orderId });
}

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
      if (session.payment_status === "paid") {
        const order = await orderForSession(session);
        if (order) await markOrderPaid(order, session.payment_intent || session.id);
      }
    }
    if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      const order = await orderForSession(session);
      // cancelOrder is a no-op for delivered/cancelled orders and restores
      // stock + coupon exactly once.
      if (order && order.paymentStatus !== "Paid")
        await cancelOrder(order, { reason: "Payment session expired" });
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
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(req.params.sessionId);
    } catch {
      throw new ApiError(400, "Invalid payment session");
    }
    const order = await orderForSession(session);
    if (!order || order.customerId !== req.user.id) throw new ApiError(404, "Order not found");
    const updated =
      session.payment_status === "paid"
        ? await markOrderPaid(order, session.payment_intent || session.id)
        : order;
    ok(res, { order: updated, paymentStatus: updated.paymentStatus });
  })
);

// POST /api/payments/cancel-verify {sessionId} — cancel-page confirmation.
// Verifies the session with Stripe; an expired/unpaid session cancels the
// order and restores stock + coupon. Idempotent for already-cancelled orders.
// (JSON parser is attached here because this router mounts before the global one.)
router.post(
  "/cancel-verify",
  express.json({ limit: "16kb" }),
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    if (!stripe) throw new ApiError(503, "Online payment is not configured");
    const sessionId = String(req.body?.sessionId || "").trim();
    if (!sessionId) throw new ApiError(400, "Payment session id is required");
    let session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch {
      throw new ApiError(400, "Invalid payment session");
    }
    const order = await orderForSession(session);
    if (!order || order.customerId !== req.user.id) throw new ApiError(404, "Order not found");

    if (session.payment_status === "paid") {
      const paid = await markOrderPaid(order, session.payment_intent || session.id);
      return ok(res, { order: paid, cancelled: false, paymentStatus: paid.paymentStatus });
    }
    if (order.status === "Cancelled")
      return ok(res, { order, cancelled: true, alreadyCancelled: true });
    if (order.status === "Delivered")
      throw new ApiError(400, "A delivered order cannot be cancelled");

    // Session is expired or still unpaid (customer backed out of checkout).
    // Expire a still-open session so it can never be paid after cancellation.
    if (session.status === "open") {
      try {
        await stripe.checkout.sessions.expire(session.id);
      } catch {
        // Best effort — cancellation below still proceeds.
      }
    }
    const cancelled = await cancelOrder(order, { reason: "Payment cancelled" });
    ok(res, {
      order: cancelled || order,
      cancelled: Boolean(cancelled),
      alreadyCancelled: !cancelled,
    });
  })
);

module.exports = router;
