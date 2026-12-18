const { col } = require("../config/db");

/**
 * Store ids belonging to deactivated managers. Their products/stores are
 * hidden from the public catalogue (manager APIs already 403 via
 * requireRole). A manager is linked to a store by user.storeId and/or
 * store.managerId, so both are checked. Cached briefly — this runs on
 * every public catalogue request.
 */
let cache = { at: 0, storeIds: [] };
const CACHE_MS = 30 * 1000;

async function deactivatedStoreIds() {
  if (Date.now() - cache.at < CACHE_MS) return cache.storeIds;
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
  cache = { at: Date.now(), storeIds: [...storeIds] };
  return cache.storeIds;
}

module.exports = { deactivatedStoreIds };
