const router = require("express").Router();
const { col } = require("../config/db");
const { requireAuth, requireRole } = require("../middleware/auth");
const { ApiError, asyncHandler, ok, toObjectId, parseInteger } = require("../utils/helpers");
const {
  getCartDoc,
  enrichedCart,
  saveCart,
  clearCart,
  assertNoCheckoutLock,
} = require("../services/cart");
const { assertProductPurchasable } = require("../services/visibility");

router.use(requireAuth, requireRole("customer"));

router.get(
  "/",
  asyncHandler(async (req, res) => ok(res, await enrichedCart(req.user.id)))
);

// POST /api/cart {productId, qty?, replaceStore?}
router.post(
  "/",
  asyncHandler(async (req, res) => {
    const { productId, qty = 1, replaceStore = false } = req.body || {};
    const addQty = parseInteger(qty);
    if (addQty === null || addQty < 1)
      throw new ApiError(400, "Quantity must be a positive whole number");
    const _id = toObjectId(productId);
    if (!_id) throw new ApiError(400, "Invalid product id");
    await assertNoCheckoutLock(req.user.id);
    const product = await (await col("products")).findOne({ _id });
    await assertProductPurchasable(product);
    if (product.stock <= 0) throw new ApiError(400, "This product is out of stock");

    const cart = await getCartDoc(req.user.id);
    let items = cart.items || [];
    if (items.length && cart.storeId && cart.storeId !== product.storeId && !replaceStore) {
      return res.status(409).json({
        success: false,
        code: "DIFFERENT_STORE",
        message: `Your cart has items from ${cart.storeName || "another store"}. Clear it to order from ${product.storeName}.`,
      });
    }
    if (replaceStore && cart.storeId !== product.storeId) items = [];

    const existing = items.find((i) => i.productId === String(_id));
    const nextQty = (existing?.qty || 0) + addQty;
    if (nextQty > product.stock)
      throw new ApiError(400, `Only ${product.stock} unit(s) available in stock`);
    if (existing) existing.qty = nextQty;
    else items.push({ productId: String(_id), qty: nextQty });

    await saveCart(req.user.id, items, product.storeId, product.storeName);
    ok(res, await enrichedCart(req.user.id));
  })
);

// PATCH /api/cart {productId, qty, replaceStore?} — qty 0 removes the item.
// Single-store rule applies exactly like POST.
router.patch(
  "/",
  asyncHandler(async (req, res) => {
    const { productId, qty, replaceStore = false } = req.body || {};
    const nextQty = parseInteger(qty);
    if (nextQty === null || nextQty < 0)
      throw new ApiError(400, "Quantity must be a whole number of 0 or more");
    const _id = toObjectId(productId);
    if (!_id) throw new ApiError(400, "Invalid product id");
    await assertNoCheckoutLock(req.user.id);
    const product = await (await col("products")).findOne({ _id });
    if (!product) throw new ApiError(404, "Product not found");
    if (nextQty > 0) await assertProductPurchasable(product);
    if (nextQty > product.stock)
      throw new ApiError(400, `Only ${product.stock} unit(s) available in stock`);
    const cart = await getCartDoc(req.user.id);
    let items = cart.items || [];
    if (nextQty > 0 && items.length && cart.storeId && cart.storeId !== product.storeId) {
      if (!replaceStore) {
        return res.status(409).json({
          success: false,
          code: "DIFFERENT_STORE",
          message: `Your cart has items from ${cart.storeName || "another store"}. Clear it to order from ${product.storeName}.`,
        });
      }
      items = [];
    }
    if (nextQty === 0) items = items.filter((i) => i.productId !== String(_id));
    else {
      const existing = items.find((i) => i.productId === String(_id));
      if (existing) existing.qty = nextQty;
      else items.push({ productId: String(_id), qty: nextQty });
    }
    // Keep the cart's store unless it was empty or replaced above.
    const switchedStore = nextQty > 0 && (!cart.storeId || cart.storeId !== product.storeId);
    const storeId = items.length ? (switchedStore ? product.storeId : cart.storeId) : "";
    const storeName = items.length ? (switchedStore ? product.storeName : cart.storeName) : "";
    await saveCart(req.user.id, items, storeId, storeName);
    ok(res, await enrichedCart(req.user.id));
  })
);

router.delete(
  "/:productId",
  asyncHandler(async (req, res) => {
    const _id = toObjectId(req.params.productId);
    if (!_id) throw new ApiError(400, "Invalid product id");
    await assertNoCheckoutLock(req.user.id);
    const cart = await getCartDoc(req.user.id);
    const items = (cart.items || []).filter((i) => i.productId !== String(_id));
    await saveCart(req.user.id, items, items.length ? cart.storeId : "", items.length ? cart.storeName : "");
    ok(res, await enrichedCart(req.user.id));
  })
);

router.post(
  "/clear",
  asyncHandler(async (req, res) => {
    await assertNoCheckoutLock(req.user.id);
    await clearCart(req.user.id);
    ok(res, await enrichedCart(req.user.id));
  })
);

module.exports = router;
