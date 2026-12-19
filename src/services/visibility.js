const { col } = require("../config/db");
const { ApiError } = require("../utils/helpers");

/**
 * Store ids belonging to deactivated managers. Their products/stores are
 * hidden from the public catalogue (manager APIs already 403 via
 * requireRole). A manager is linked to a store by user.storeId and/or
 * store.managerId, so both are checked.
 *
 * Deliberately NOT cached: deactivation must hide the store in the very
 * next catalogue read (a 30s cache left a just-deactivated manager's
 * products visible in the shop). The user collection is tiny, so this
 * lookup is cheap next to the product aggregation it guards.
 */
async function deactivatedStoreIds() {
  const users = await col("user");
  const deactivated = await users
    .find({ role: "manager", status: "deactivated" }, { projection: { storeId: 1 } })
    .toArray();
  const storeIds = new Set(deactivated.map((u) => u.storeId).filter(Boolean));
  if (deactivated.length) {
    const managerIds = deactivated.map((u) => String(u._id));
    const stores = await (await col("stores"))
      .find({ managerId: { $in: managerIds } }, { projection: { _id: 1 } })
      .toArray();
    for (const store of stores) storeIds.add(String(store._id));
  }
  return [...storeIds];
}

/**
 * A deactivated manager's products are not just hidden from listings —
 * they must not be purchasable by direct id either (cart/wishlist/order
 * by product id previously succeeded after deactivation).
 */
async function assertProductPurchasable(product) {
  const hiddenStores = await deactivatedStoreIds();
  if (!product || hiddenStores.includes(product.storeId))
    throw new ApiError(404, "Product not found");
}

module.exports = { deactivatedStoreIds, assertProductPurchasable };
