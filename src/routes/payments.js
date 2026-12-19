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

/**
 * A session only settles an order when it was created for that order
 * and for exactly the order total in BDT. (Sessions are created
 * server-side, but amount/currency are verified anyway so a mismatched
 * or tampered session can never mark an order paid.)
 */
function sessionMatchesOrder(session, order) {
  return (
    session.metadata?.orderId === String(order._id) &&
    session.currency === "bdt" &&
    session.amount_total === Math.round(Number(order.total) * 100)
  );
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
        if (order && sessionMatchesOrder(session, order))
          await markOrderPaid(order, session.payment_intent || session.id);
      }
    }
    if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      const order = await orderForSession(session);
      // Only the order's CURRENT session expiring cancels it. An older
      // session (replaced via /pay) expiring must not cancel an order
      // whose newer session is still payable. cancelOrder is a no-op
      // for delivered/cancelled orders and restores stock + coupon once.
      const isCurrentSession = !order?.stripeSessionId || order.stripeSessionId === session.id;
      if (order && isCurrentSession && order.paymentStatus !== "Paid")
        await cancelOrder(order, { reason: "Payment session expired", requireUnpaid: true });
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
    if (session.payment_status === "paid" && !sessionMatchesOrder(session, order))
      throw new ApiError(400, "Payment amount does not match this order");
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
      if (!sessionMatchesOrder(session, order))
        throw new ApiError(400, "Payment amount does not match this order");
      const paid = await markOrderPaid(order, session.payment_intent || session.id);
      return ok(res, { order: paid, cancelled: false, paymentStatus: paid.paymentStatus });
    }
    // Expire a still-open session so it can never be paid after
    // cancellation — including when the order was already cancelled
    // through another path while this session stayed open.
    if (session.status === "open") {
      try {
        await stripe.checkout.sessions.expire(session.id);
      } catch {
        // Best effort — cancellation below still proceeds.
      }
    }
    if (order.status === "Cancelled")
      return ok(res, { order, cancelled: true, alreadyCancelled: true });
    if (order.status === "Delivered")
      throw new ApiError(400, "A delivered order cannot be cancelled");
    // A replaced (non-current) session backing out must not cancel an
    // order whose newer session is still payable.
    if (order.stripeSessionId && order.stripeSessionId !== session.id)
      return ok(res, { order, cancelled: false, paymentStatus: order.paymentStatus });

    const cancelled = await cancelOrder(order, {
      reason: "Payment cancelled",
      requireUnpaid: true,
    });
    ok(res, {
      order: cancelled || order,
      cancelled: Boolean(cancelled),
      alreadyCancelled: !cancelled,
    });
  })
);

module.exports = router;
