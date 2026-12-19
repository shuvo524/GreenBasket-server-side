const { col } = require("../config/db");
const env = require("../config/env");
const stripe = require("../config/stripe");
const { toObjectId } = require("../utils/helpers");
const { clearCart } = require("./cart");

async function decrementStock(items) {
  const products = await col("products");
  const done = [];
  for (const item of items) {
    const result = await products.updateOne(
      { _id: toObjectId(item.productId), stock: { $gte: item.qty } },
      { $inc: { stock: -item.qty } }
    );
    if (result.modifiedCount === 0) {
      await restoreStock(done);
      return false;
    }
    done.push(item);
  }
  return true;
}

async function restoreStock(items) {
  const products = await col("products");
  for (const item of items || []) {
    const _id = toObjectId(item.productId);
    if (_id) await products.updateOne({ _id }, { $inc: { stock: item.qty } });
  }
}

async function recordTransaction(order, { transactionId, status, method }) {
  const transactions = await col("transactions");
  try {
    await upsertTransaction(transactions, order, { transactionId, status, method });
  } catch (err) {
    // Unique transactionId index: a concurrent writer inserted first.
    if (err?.code !== 11000) throw err;
    await transactions.updateOne(
      { transactionId },
      { $set: { status, paymentStatus: status, updatedAt: new Date() } }
    );
  }
}

async function upsertTransaction(transactions, order, { transactionId, status, method }) {
  await transactions.updateOne(
    { transactionId },
    {
      $set: {
        transactionId,
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        customerId: order.customerId,
        customerName: order.customerName,
        ...(order.customerEmail ? { customerEmail: order.customerEmail } : {}),
        amount: order.total,
        status,
        paymentStatus: status,
        method,
        updatedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true }
  );
}

/** Give back one coupon use, only if this order actually counted one. Idempotent. */
async function restoreCoupon(order) {
  if (!order.couponCode || !order.couponCounted) return false;
  // Claim the restore first so concurrent cancels cannot double-decrement.
  const claimed = await (await col("orders")).updateOne(
    { _id: order._id, couponCounted: true },
    { $set: { couponCounted: false } }
  );
  if (!claimed.modifiedCount) return false;
  await (await col("coupons")).updateOne(
    { code: order.couponCode, usedCount: { $gt: 0 } },
    { $inc: { usedCount: -1 } }
  );
  return true;
}

/**
 * Atomically reserve one coupon use at order creation (COD and Stripe
 * alike). Checking usedCount and incrementing later raced: two
 * concurrent orders both passed a usageLimit of 1 (usedCount ended at
 * 2), and unpaid Stripe orders never counted at all, so a limit-1
 * coupon could discount unlimited Stripe orders. The reservation is
 * released by restoreCoupon when the order is cancelled.
 * Returns true when the use was claimed.
 */
async function claimCoupon(coupon) {
  const now = new Date();
  const claimed = await (await col("coupons")).updateOne(
    {
      _id: coupon._id,
      isActive: { $ne: false },
      $and: [
        {
          $or: [
            { usageLimit: { $exists: false } },
            { usageLimit: null },
            { usageLimit: 0 },
            { $expr: { $lt: [{ $ifNull: ["$usedCount", 0] }, "$usageLimit"] } },
          ],
        },
        {
          $or: [
            { expiresAt: { $exists: false } },
            { expiresAt: null },
            { expiresAt: { $gt: now } },
          ],
        },
      ],
    },
    { $inc: { usedCount: 1 } }
  );
  return claimed.modifiedCount > 0;
}

/** Release a claimCoupon reservation when order creation fails. */
async function releaseCouponClaim(coupon) {
  if (!coupon) return;
  await (await col("coupons")).updateOne(
    { _id: coupon._id, usedCount: { $gt: 0 } },
    { $inc: { usedCount: -1 } }
  );
}

/** Mark any transaction records for this order as Cancelled. */
async function syncTransactionCancelled(order, status = "Cancelled") {
  const or = [{ orderId: String(order._id) }];
  if (order.transactionId) or.push({ transactionId: order.transactionId });
  await (await col("transactions")).updateMany(
    { $or: or },
    { $set: { status, paymentStatus: status, updatedAt: new Date() } }
  );
}

/**
 * Cancel an order exactly once: status + history, stock restore, coupon
 * restore, transaction sync. Returns the updated order, or null when the
 * order was already Delivered/Cancelled (nothing changed).
 */
async function cancelOrder(
  order,
  { reason = "", paymentStatus, fromStatuses, requireUnpaid = false } = {}
) {
  const orders = await col("orders");
  const filter = { _id: order._id };
  filter.status = fromStatuses
    ? { $in: fromStatuses }
    : { $nin: ["Delivered", "Cancelled"] };
  if (requireUnpaid) filter.paymentStatus = { $ne: "Paid" };
  const set = { status: "Cancelled" };
  if (reason) set.cancelReason = reason;
  // Claim the transition atomically and read the pre-image: payment
  // status decisions must use the state at claim time, not a stale read
  // (a payment landing concurrently must not be overwritten).
  const prev = await orders.findOneAndUpdate(
    filter,
    { $set: set, $push: { statusHistory: { status: "Cancelled", at: new Date() } } },
    { returnDocument: "before" }
  );
  if (!prev) return null;
  // Keep order + transaction payment status aligned: paid orders await
  // a refund, unpaid cancelled orders are "Cancelled" (not "Unpaid").
  const finalPaymentStatus =
    paymentStatus || (prev.paymentStatus === "Paid" ? "Refund Pending" : "Cancelled");
  await orders.updateOne({ _id: order._id }, { $set: { paymentStatus: finalPaymentStatus } });
  await restoreStock(prev.items);
  await restoreCoupon(prev);
  await syncTransactionCancelled(prev, finalPaymentStatus);
  return orders.findOne({ _id: order._id });
}

/** COD collected on delivery: order + transaction both become Paid. */
async function syncCodDelivered(order) {
  const transactionId = order.transactionId || `COD-${order.orderNumber}`;
  await (await col("orders")).updateOne(
    { _id: order._id },
    { $set: { paymentStatus: "Paid", transactionId, paidAt: new Date() } }
  );
  await recordTransaction(order, { transactionId, status: "Paid", method: "COD" });
}

/**
 * Idempotently mark an order paid: transaction, coupon usage, cart clear.
 * The Paid transition is claimed atomically, so concurrent webhook +
 * verify calls cannot double-count the coupon. A second, different
 * payment for an already-paid (or cancelled) order is recorded as
 * Refund Pending instead of silently swallowing the money.
 */
async function markOrderPaid(order, transactionId, method = "Stripe") {
  const orders = await col("orders");
  const claimed = await orders.findOneAndUpdate(
    {
      _id: order._id,
      status: { $ne: "Cancelled" },
      paymentStatus: { $nin: ["Paid", "Refund Pending"] },
    },
    { $set: { paymentStatus: "Paid", transactionId, paidAt: new Date() } },
    { returnDocument: "before" }
  );
  if (claimed) {
    await recordTransaction(claimed, { transactionId, status: "Paid", method });
    if (claimed.couponCode && !claimed.couponCounted) {
      // Legacy orders created before coupon reservation at checkout.
      const counted = await orders.updateOne(
        { _id: order._id, couponCounted: { $ne: true } },
        { $set: { couponCounted: true } }
      );
      if (counted.modifiedCount)
        await (await col("coupons")).updateOne(
          { code: claimed.couponCode },
          { $inc: { usedCount: 1 } }
        );
    }
    await clearCart(claimed.customerId);
    return orders.findOne({ _id: order._id });
  }
  const fresh = await orders.findOne({ _id: order._id });
  if (!fresh) return fresh;
  if (fresh.paymentStatus === "Paid" && fresh.transactionId === transactionId)
    return fresh; // webhook/verify retry of the same payment
  // Money arrived for a cancelled order, or a duplicate payment for a
  // paid order (e.g. two open checkout sessions both paid): flag the
  // extra payment for refund, never resurrect or overwrite the order.
  if (fresh.status === "Cancelled" && fresh.paymentStatus !== "Refund Pending")
    await orders.updateOne(
      { _id: order._id, status: "Cancelled", paymentStatus: { $nin: ["Paid", "Refund Pending"] } },
      { $set: { paymentStatus: "Refund Pending", transactionId } }
    );
  await recordTransaction(fresh, { transactionId, status: "Refund Pending", method });
  return orders.findOne({ _id: order._id });
}

/** Create a Stripe Checkout Session for an existing unpaid order. */
async function createStripeCheckoutSession(order, customerEmail) {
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
  return stripe.checkout.sessions.create({
    mode: "payment",
    payment_method_types: ["card"],
    customer_email: customerEmail || undefined,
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
    cancel_url: `${env.clientUrl}/payment/cancel?order=${order.orderNumber}&session_id={CHECKOUT_SESSION_ID}`,
  });
}

module.exports = {
  decrementStock,
  restoreStock,
  recordTransaction,
  restoreCoupon,
  claimCoupon,
  releaseCouponClaim,
  syncTransactionCancelled,
  cancelOrder,
  syncCodDelivered,
  markOrderPaid,
  createStripeCheckoutSession,
};
