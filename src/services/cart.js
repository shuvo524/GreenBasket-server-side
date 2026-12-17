const { col } = require("../config/db");
const { toObjectId, effectivePrice, priceBreakdown } = require("../utils/helpers");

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
  const items = [];
  for (const item of cart.items || []) {
    const _id = toObjectId(item.productId);
    if (!_id) continue;
    const product = await products.findOne({ _id });
    if (!product) continue;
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

module.exports = { getCartDoc, enrichedCart, saveCart, clearCart };
