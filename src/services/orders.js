const { col } = require("../config/db");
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
        amount: order.total,
        status,
        paymentStatus: status,
        method,
        createdAt: new Date(),
      },
    },
    { upsert: true }
  );
}

/** Idempotently mark an order paid: transaction, coupon usage, cart clear. */
async function markOrderPaid(order, transactionId, method = "Stripe") {
  const orders = await col("orders");
  const fresh = await orders.findOne({ _id: order._id });
  if (!fresh || fresh.paymentStatus === "Paid") return fresh;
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

module.exports = { decrementStock, restoreStock, recordTransaction, markOrderPaid };
