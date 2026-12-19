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

/** Mark any transaction records for this order as Cancelled. */
async function syncTransactionCancelled(order) {
  const or = [{ orderId: String(order._id) }];
  if (order.transactionId) or.push({ transactionId: order.transactionId });
  await (await col("transactions")).updateMany(
    { $or: or },
    { $set: { status: "Cancelled", paymentStatus: "Cancelled", updatedAt: new Date() } }
  );
}

/**
 * Cancel an order exactly once: status + history, stock restore, coupon
 * restore, transaction sync. Returns the updated order, or null when the
 * order was already Delivered/Cancelled (nothing changed).
 */
async function cancelOrder(order, { reason = "", paymentStatus } = {}) {
  const orders = await col("orders");
  const set = { status: "Cancelled" };
  if (reason) set.cancelReason = reason;
  // Keep order + transaction payment status aligned: an unpaid cancelled
  // order is "Cancelled" (not left "Unpaid"); paid orders keep their status
  // unless the caller overrides (e.g. manager cancel -> "Refund Pending").
  if (paymentStatus) set.paymentStatus = paymentStatus;
  else if (order.paymentStatus !== "Paid") set.paymentStatus = "Cancelled";
  const claimed = await orders.updateOne(
    { _id: order._id, status: { $nin: ["Delivered", "Cancelled"] } },
    { $set: set, $push: { statusHistory: { status: "Cancelled", at: new Date() } } }
  );
  if (!claimed.modifiedCount) return null;
  await restoreStock(order.items);
  await restoreCoupon(order);
  await syncTransactionCancelled(order);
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

/** Idempotently mark an order paid: transaction, coupon usage, cart clear. */
async function markOrderPaid(order, transactionId, method = "Stripe") {
  const orders = await col("orders");
  const fresh = await orders.findOne({ _id: order._id });
  if (!fresh || fresh.paymentStatus === "Paid") return fresh;
  if (fresh.status === "Cancelled") {
    // Money arrived after cancellation (e.g. a still-open checkout session):
    // flag it for refund instead of resurrecting the order.
    await orders.updateOne(
      { _id: order._id },
      { $set: { paymentStatus: "Refund Pending", transactionId } }
    );
    await recordTransaction(fresh, { transactionId, status: "Refund Pending", method });
    return orders.findOne({ _id: order._id });
  }
  await orders.updateOne(
    { _id: order._id },
    { $set: { paymentStatus: "Paid", transactionId, paidAt: new Date() } }
  );
  await recordTransaction(fresh, { transactionId, status: "Paid", method });
  if (fresh.couponCode && !fresh.couponCounted) {
    await (await col("coupons")).updateOne(
      { code: fresh.couponCode },
      { $inc: { usedCount: 1 } }
    );
    await orders.updateOne({ _id: order._id }, { $set: { couponCounted: true } });
  }
  await clearCart(fresh.customerId);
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
  syncTransactionCancelled,
  cancelOrder,
  syncCodDelivered,
  markOrderPaid,
  createStripeCheckoutSession,
};
