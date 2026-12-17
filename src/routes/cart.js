const router = require("express").Router();
const { col } = require("../config/db");
const { requireAuth, requireRole } = require("../middleware/auth");
const { ApiError, asyncHandler, ok, toObjectId } = require("../utils/helpers");
const { getCartDoc, enrichedCart, saveCart, clearCart } = require("../services/cart");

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
    const _id = toObjectId(productId);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const product = await (await col("products")).findOne({ _id });
    if (!product) throw new ApiError(404, "Product not found");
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
    const nextQty = (existing?.qty || 0) + Math.max(1, Number(qty) || 1);
    if (nextQty > product.stock)
      throw new ApiError(400, `Only ${product.stock} unit(s) available in stock`);
    if (existing) existing.qty = nextQty;
    else items.push({ productId: String(_id), qty: nextQty });

    await saveCart(req.user.id, items, product.storeId, product.storeName);
    ok(res, await enrichedCart(req.user.id));
  })
);

// PATCH /api/cart {productId, qty}
router.patch(
  "/",
  asyncHandler(async (req, res) => {
    const { productId, qty } = req.body || {};
    const _id = toObjectId(productId);
    if (!_id) throw new ApiError(400, "Invalid product id");
    const product = await (await col("products")).findOne({ _id });
    if (!product) throw new ApiError(404, "Product not found");
    const cart = await getCartDoc(req.user.id);
    let items = cart.items || [];
    const nextQty = Number(qty);
    if (!Number.isFinite(nextQty) || nextQty < 0) throw new ApiError(400, "Invalid quantity");
    if (nextQty > product.stock)
      throw new ApiError(400, `Only ${product.stock} unit(s) available in stock`);
    if (nextQty === 0) items = items.filter((i) => i.productId !== String(_id));
    else {
      const existing = items.find((i) => i.productId === String(_id));
      if (existing) existing.qty = nextQty;
      else items.push({ productId: String(_id), qty: nextQty });
    }
    await saveCart(req.user.id, items, items.length ? cart.storeId : "", items.length ? cart.storeName : "");
    ok(res, await enrichedCart(req.user.id));
  })
);

router.delete(
  "/:productId",
  asyncHandler(async (req, res) => {
    const cart = await getCartDoc(req.user.id);
    const items = (cart.items || []).filter((i) => i.productId !== req.params.productId);
    await saveCart(req.user.id, items, items.length ? cart.storeId : "", items.length ? cart.storeName : "");
    ok(res, await enrichedCart(req.user.id));
  })
);

router.post(
  "/clear",
  asyncHandler(async (req, res) => {
    await clearCart(req.user.id);
    ok(res, await enrichedCart(req.user.id));
  })
);

module.exports = router;
