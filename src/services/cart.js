const { col } = require("../config/db");
const crypto = require("crypto");
const { toObjectId, effectivePrice, priceBreakdown, ApiError } = require("../utils/helpers");
const { deactivatedStoreIds } = require("./visibility");

async function getCartDoc(customerId) {
  const carts = await col("carts");
  return (
    (await carts.findOne({ customerId })) || {
      customerId,
      storeId: "",
      storeName: "",
      items: [],
    }
  );
}

/** Cart enriched with live product data + price breakdown. */
async function enrichedCart(customerId) {
  const cart = await getCartDoc(customerId);
  const products = await col("products");
  const hiddenStores = await deactivatedStoreIds();
  const items = [];
  for (const item of cart.items || []) {
    const _id = toObjectId(item.productId);
    if (!_id) continue;
    const product = await products.findOne({ _id });
    // Deleted products and deactivated stores' products drop out of the
    // cart, so they can never reach checkout by a stale cart entry.
    if (!product || hiddenStores.includes(product.storeId)) continue;
    items.push({
      productId: String(product._id),
      name: product.name,
      image: product.image,
      unit: product.unit,
      category: product.category,
      storeId: product.storeId,
      storeName: product.storeName,
      price: effectivePrice(product),
      regularPrice: product.price,
      stock: product.stock,
      qty: item.qty,
      lineTotal: effectivePrice(product) * item.qty,
    });
  }
  const breakdown = priceBreakdown(items);
  return {
    customerId,
    storeId: items[0]?.storeId || "",
    storeName: items[0]?.storeName || "",
    items,
    totalQuantity: items.reduce((s, i) => s + i.qty, 0),
    ...breakdown,
  };
}

async function saveCart(customerId, items, storeId = "", storeName = "") {
  const carts = await col("carts");
  await carts.updateOne(
    { customerId },
    { $set: { customerId, items, storeId, storeName, updatedAt: new Date() } },
    { upsert: true }
  );
}

const clearCart = (customerId) => saveCart(customerId, [], "", "");

/**
 * One checkout at a time per customer. Without this, two concurrent
 * POST /api/orders with the same cart can both pass the cart/stock
 * checks and create duplicate orders. The lock lives on the cart doc,
 * is claimed atomically, and expires so a crashed request cannot wedge
 * checkout forever.
 */
const CHECKOUT_LOCK_MS = 120000;

async function acquireCheckoutLock(customerId) {
  const carts = await col("carts");
  const token = crypto.randomUUID();
  const now = new Date();
  const claimed = await carts.findOneAndUpdate(
    {
      customerId,
      $or: [
        { checkoutLockToken: { $exists: false } },
        { checkoutLockToken: null },
        { checkoutLockToken: "" },
        { checkoutLockExpiresAt: { $lt: now } },
      ],
    },
    {
      $set: {
        checkoutLockToken: token,
        checkoutLockExpiresAt: new Date(now.getTime() + CHECKOUT_LOCK_MS),
      },
    },
    { returnDocument: "after" }
  );
  if (claimed) return token;
  // No cart doc yet (checkout attempted with no cart): create one so the
  // caller gets the proper "cart is empty" error, not a lock conflict.
  const existing = await carts.findOne({ customerId });
  if (existing) return null;
  try {
    await carts.insertOne({
      customerId,
      items: [],
      storeId: "",
      storeName: "",
      checkoutLockToken: token,
      checkoutLockExpiresAt: new Date(now.getTime() + CHECKOUT_LOCK_MS),
      updatedAt: now,
    });
    return token;
  } catch (err) {
    if (err?.code === 11000) return null; // concurrent checkout won
    throw err;
  }
}

async function releaseCheckoutLock(customerId, token) {
  if (!token) return;
  const carts = await col("carts");
  await carts.updateOne(
    { customerId, checkoutLockToken: token },
    { $set: { checkoutLockToken: "", checkoutLockExpiresAt: null } }
  );
}

/** Cart mutations are refused while a checkout for this cart is running. */
async function assertNoCheckoutLock(customerId) {
  const cart = await getCartDoc(customerId);
  if (
    cart.checkoutLockToken &&
    cart.checkoutLockExpiresAt &&
    new Date(cart.checkoutLockExpiresAt) > new Date()
  )
    throw new ApiError(409, "Checkout is in progress. Please wait a moment.");
}

module.exports = {
  getCartDoc,
  enrichedCart,
  saveCart,
  clearCart,
  acquireCheckoutLock,
  releaseCheckoutLock,
  assertNoCheckoutLock,
};
